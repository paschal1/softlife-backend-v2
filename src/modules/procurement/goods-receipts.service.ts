import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import type { AuthContext } from '../../auth/auth.types';
import { nextDocumentNumber } from '../../common/db/document-numbers';
import { uuidv7 } from '../../common/ids/uuidv7';
import type { DB } from '../../database/database.types';
import { TenantDatabase } from '../../database/tenant-database.service';
import { EventPublisher } from '../../events/event-publisher.service';
import { EventTypes } from '../../events/event-types';
import { DocumentApproval } from '../approvals/document-approval.service';
import { StockLedger, type LedgerEntry } from '../inventory/stock-ledger.service';
import { purchaseOrderStatusAfterReceipt } from '../stock-control/counting';
import { SuppliersService } from '../suppliers/suppliers.service';
import type { CreateGoodsReceiptDto, GoodsReceiptDto, GoodsReceiptQueryDto, ReceiptDifferenceDto } from './dto/procurement.dto';

type Trx = Transaction<DB>;

/**
 * Deliveries in. A receipt is checked against its purchase order, then posted: stock in (good
 * units Available, damaged ones straight to Damaged), the order's progress, the supplier's last
 * price, and a bill for what we now owe. Waits in the approval queue when the rules say so.
 */
@Injectable()
export class GoodsReceiptsService {
  constructor(
    private readonly tenantDb: TenantDatabase,
    private readonly events: EventPublisher,
    private readonly approval: DocumentApproval,
    private readonly ledger: StockLedger,
    private readonly suppliers: SuppliersService,
  ) {}

  async create(auth: AuthContext, dto: CreateGoodsReceiptDto): Promise<GoodsReceiptDto> {
    const id = dto.id ?? uuidv7();
    if (dto.opening && (dto.supplierId || dto.purchaseOrderId)) throw new BadRequestException('Opening stock has no supplier or order');
    if (dto.lines.every((l) => l.quantity === 0 && !l.damagedQuantity)) throw new BadRequestException('Nothing was received');
    const exists = await this.tenantDb.transaction((trx) => trx.selectFrom('goods_receipts').select('id').where('id', '=', id).executeTakeFirst());
    if (exists) return this.get(auth, id);

    const decision = await this.approval.atSubmit(auth, 'receive_stock', dto.managerApproval);
    await this.tenantDb.transaction(async (trx) => {
      let supplierId = dto.supplierId ?? null;
      if (dto.purchaseOrderId) {
        const po = await trx.selectFrom('purchase_orders').select(['status', 'supplier_id', 'location_id']).where('id', '=', dto.purchaseOrderId).forUpdate().executeTakeFirst();
        if (!po) throw new NotFoundException('Purchase order not found');
        if (!['approved', 'sent', 'partially_received'].includes(po.status)) throw new ConflictException(`This order is ${po.status.replace(/_/g, ' ')}: it can't be received against`);
        if (po.location_id !== dto.locationId) throw new BadRequestException('This order is for a different branch');
        supplierId ??= po.supplier_id;
        if (supplierId !== po.supplier_id) throw new BadRequestException('This order is from a different supplier');
      }
      const supplier = supplierId ? await trx.selectFrom('suppliers').select(['name', 'is_active']).where('id', '=', supplierId).executeTakeFirst() : null;
      if (supplierId && !supplier) throw new BadRequestException('Unknown supplier');

      const products = await trx.selectFrom('products').select(['id', 'name', 'unit', 'tracks_stock', 'tracks_batches']).where('id', 'in', [...new Set(dto.lines.map((l) => l.productId))]).execute();
      const unitIds = dto.lines.map((l) => l.unitId).filter((u): u is string => !!u);
      const units = unitIds.length ? await trx.selectFrom('product_units').select(['id', 'product_id', 'name', 'factor']).where('id', 'in', unitIds).execute() : [];
      const poLines = dto.purchaseOrderId ? await trx.selectFrom('purchase_order_lines').selectAll().where('purchase_order_id', '=', dto.purchaseOrderId).execute() : [];

      await trx
        .insertInto('goods_receipts')
        .values({
          id,
          organization_id: auth.organizationId,
          number: await nextDocumentNumber(trx, auth.organizationId, 'goods_receipt'),
          location_id: dto.locationId,
          supplier_id: supplierId,
          supplier_name: supplier?.name ?? (dto.supplierName?.trim() || null),
          purchase_order_id: dto.purchaseOrderId ?? null,
          invoice_number: dto.invoiceNumber?.trim() || null,
          invoice_total_kobo: dto.invoiceTotalMinor ?? null,
          opening: dto.opening ?? false,
          status: 'pending_approval',
          note: dto.note?.trim() || null,
          submitted_by: auth.userId,
          decided_by: null,
          decided_at: null,
          decision_note: null,
        })
        .execute();

      await trx
        .insertInto('goods_receipt_lines')
        .values(
          dto.lines.map((l, i) => {
            const p = products.find((x) => x.id === l.productId);
            if (!p) throw new BadRequestException('Unknown product');
            if (l.quantity === 0 && !l.damagedQuantity) throw new BadRequestException(`Line ${i + 1}: nothing received`);
            if (!p.tracks_stock) throw new BadRequestException(`${p.name} doesn't track stock`);
            if (p.tracks_batches && !l.expiryDate) throw new BadRequestException(`${p.name} tracks expiry: enter the expiry date`);
            const poLine = l.purchaseOrderLineId ? poLines.find((x) => x.id === l.purchaseOrderLineId) : undefined;
            if (l.purchaseOrderLineId && poLine?.product_id !== p.id) throw new BadRequestException(`That order line isn't ${p.name}`);
            const unitId = l.unitId ?? poLine?.product_unit_id ?? null;
            const unit = unitId ? (units.find((u) => u.id === unitId) ?? null) : null;
            if (l.unitId && unit?.product_id !== p.id) throw new BadRequestException(`That pack size doesn't belong to ${p.name}`);
            const factor = unit?.factor ?? poLine?.unit_factor ?? 1;
            return {
              id: uuidv7(),
              organization_id: auth.organizationId,
              goods_receipt_id: id,
              line_no: i + 1,
              product_id: p.id,
              product_unit_id: unitId,
              unit_name: unit?.name ?? poLine?.unit_name ?? p.unit,
              unit_factor: factor,
              quantity: l.quantity,
              damaged_quantity: l.damagedQuantity ?? 0,
              unit_cost_kobo: l.unitCostMinor ?? poLine?.unit_price_kobo ?? null,
              batch_number: l.batchNumber?.trim() || null,
              expiry_date: l.expiryDate ?? null,
              purchase_order_line_id: poLine?.id ?? null,
            };
          }),
        )
        .execute();

      if (decision.post) await this.post(trx, auth, id, decision.approvedBy);
      else {
        await this.record(trx, id, 'submitted');
        await this.events.record(trx, {
          type: EventTypes.ApprovalRequested,
          aggregateType: 'goods_receipt',
          aggregateId: id,
          locationId: dto.locationId,
          payload: { kind: 'goods_receipt', title: `Delivery from ${supplier?.name ?? dto.supplierName ?? (dto.opening ? 'opening stock' : 'a supplier')}`, valueMinor: await this.value(trx, id) },
        });
      }
    });
    return this.get(auth, id);
  }

  async decide(auth: AuthContext, id: string, approve: boolean, note?: string): Promise<GoodsReceiptDto> {
    await this.tenantDb.transaction(async (trx) => {
      const r = await trx.selectFrom('goods_receipts').select(['status', 'submitted_by']).where('id', '=', id).forUpdate().executeTakeFirst();
      if (!r) throw new NotFoundException('Delivery not found');
      if (r.status !== 'pending_approval') throw new ConflictException('This delivery is not waiting for approval');
      this.approval.assertCanDecide(auth, 'receive_stock', r.submitted_by);
      if (approve) await this.post(trx, auth, id, auth.userId);
      else {
        if (!note?.trim()) throw new BadRequestException('Say why it was rejected');
        await trx.updateTable('goods_receipts').set({ status: 'rejected', decided_by: auth.userId, decided_at: new Date(), decision_note: note.trim() }).where('id', '=', id).execute();
        await this.record(trx, id, 'rejected', { note: note.trim() });
      }
    });
    return this.get(auth, id);
  }

  async list(auth: AuthContext, q: GoodsReceiptQueryDto): Promise<GoodsReceiptDto[]> {
    const ids = await this.tenantDb.transaction((trx) =>
      trx
        .selectFrom('goods_receipts')
        .select('id')
        .$if(!!q.status, (qb) => qb.where('status', '=', q.status!))
        .$if(!!q.supplierId, (qb) => qb.where('supplier_id', '=', q.supplierId!))
        .$if(!!q.purchaseOrderId, (qb) => qb.where('purchase_order_id', '=', q.purchaseOrderId!))
        .orderBy('created_at', 'desc')
        .limit(200)
        .execute(),
    );
    return Promise.all(ids.map((r) => this.get(auth, r.id)));
  }

  async get(auth: AuthContext, id: string): Promise<GoodsReceiptDto> {
    return this.tenantDb.transaction(async (trx) => {
      const r = await trx
        .selectFrom('goods_receipts as g')
        .innerJoin('locations as l', 'l.id', 'g.location_id')
        .leftJoin('purchase_orders as o', 'o.id', 'g.purchase_order_id')
        .selectAll('g')
        .select(['l.name as location_name', 'o.number as po_number'])
        .where('g.id', '=', id)
        .executeTakeFirst();
      if (!r) throw new NotFoundException('Delivery not found');
      const lines = await trx
        .selectFrom('goods_receipt_lines as gl')
        .innerJoin('products as p', 'p.id', 'gl.product_id')
        .leftJoin('purchase_order_lines as pl', 'pl.id', 'gl.purchase_order_line_id')
        .selectAll('gl')
        .select(['p.name as product_name', 'pl.quantity as ordered', 'pl.received_quantity as already_received', 'pl.unit_price_kobo as ordered_price'])
        .where('gl.goods_receipt_id', '=', id)
        .orderBy('gl.line_no')
        .execute();

      const differences: ReceiptDifferenceDto[] = [];
      for (const l of lines) {
        if (l.damaged_quantity > 0) differences.push({ kind: 'damaged', productName: l.product_name, message: `${l.damaged_quantity} ${l.unit_name} arrived damaged` });
        if (r.purchase_order_id && !l.purchase_order_line_id) differences.push({ kind: 'not_ordered', productName: l.product_name, message: 'Not on the order' });
        if (l.ordered !== null) {
          const before = r.status === 'posted' ? (l.already_received ?? 0) - l.quantity - l.damaged_quantity : (l.already_received ?? 0);
          const due = l.ordered - before;
          const got = l.quantity + l.damaged_quantity;
          if (got < due) differences.push({ kind: 'short', productName: l.product_name, message: `${due - got} ${l.unit_name} fewer than ordered` });
          if (got > due) differences.push({ kind: 'over', productName: l.product_name, message: `${got - due} ${l.unit_name} more than ordered` });
          if (l.unit_cost_kobo !== null && l.ordered_price !== null && l.unit_cost_kobo !== l.ordered_price) {
            differences.push({ kind: 'price', productName: l.product_name, message: 'Price differs from the order' });
          }
        }
      }
      const seeCost = auth.permissions.has('costs.view');
      return {
        id: r.id,
        number: r.number,
        locationId: r.location_id,
        locationName: r.location_name,
        supplierId: r.supplier_id,
        supplierName: r.supplier_name,
        purchaseOrderId: r.purchase_order_id,
        purchaseOrderNumber: r.po_number,
        invoiceNumber: r.invoice_number,
        invoiceTotalMinor: seeCost ? r.invoice_total_kobo : null,
        valueMinor: seeCost ? lines.reduce((s, l) => s + (l.unit_cost_kobo ?? 0) * (l.quantity + l.damaged_quantity), 0) : null,
        opening: r.opening,
        status: r.status,
        note: r.note,
        submittedBy: r.submitted_by,
        createdAt: r.created_at,
        decidedBy: r.decided_by,
        decisionNote: r.decision_note,
        differences,
        lines: lines.map((l) => ({
          lineNo: l.line_no,
          productId: l.product_id,
          productName: l.product_name,
          unitName: l.unit_name,
          unitFactor: l.unit_factor,
          quantity: l.quantity,
          damagedQuantity: l.damaged_quantity,
          unitCostMinor: seeCost ? l.unit_cost_kobo : null,
          batchNumber: l.batch_number,
          expiryDate: l.expiry_date,
          purchaseOrderLineId: l.purchase_order_line_id,
        })),
      };
    });
  }

  /** Stock in, order progress, last prices and the supplier's bill: all in the caller's transaction. */
  private async post(trx: Trx, auth: AuthContext, id: string, approvedBy: string | null): Promise<void> {
    const r = await trx.selectFrom('goods_receipts').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
    const lines = await trx.selectFrom('goods_receipt_lines').selectAll().where('goods_receipt_id', '=', id).orderBy('line_no').execute();
    const type = r.opening ? ('opening' as const) : ('purchase' as const);
    const entries: LedgerEntry[] = [];
    for (const l of lines) {
      const unitCost = l.unit_cost_kobo === null ? null : l.unit_cost_kobo / l.unit_factor;
      const lot = { batchNumber: l.batch_number, expiryDate: l.expiry_date, supplierName: r.supplier_name };
      if (l.quantity > 0) entries.push({ productId: l.product_id, locationId: r.location_id, type, quantityDelta: l.quantity * l.unit_factor, unitCostMinor: unitCost, lot, referenceType: 'goods_receipt', referenceId: id });
      if (l.damaged_quantity > 0) {
        entries.push({ productId: l.product_id, locationId: r.location_id, type, quantityDelta: l.damaged_quantity * l.unit_factor, unitCostMinor: unitCost, lot, condition: 'damaged', reason: 'Arrived damaged', referenceType: 'goods_receipt', referenceId: id });
      }
    }
    const results = await this.ledger.record(trx, entries, { organizationId: auth.organizationId, actorId: auth.userId, batchId: id });

    if (r.purchase_order_id) {
      for (const l of lines) {
        if (!l.purchase_order_line_id) continue;
        await trx
          .updateTable('purchase_order_lines')
          .set({ received_quantity: sql`received_quantity + ${l.quantity + l.damaged_quantity}` })
          .where('id', '=', l.purchase_order_line_id)
          .execute();
      }
      const poLines = await trx.selectFrom('purchase_order_lines').select(['quantity', 'received_quantity']).where('purchase_order_id', '=', r.purchase_order_id).execute();
      const status = purchaseOrderStatusAfterReceipt(poLines.map((l) => ({ quantity: l.quantity, received: l.received_quantity })));
      await trx.updateTable('purchase_orders').set({ status, ...(status === 'received' ? { closed_at: new Date() } : {}) }).where('id', '=', r.purchase_order_id).execute();
    }

    if (r.supplier_id) {
      for (const l of lines) {
        if (l.unit_cost_kobo === null) continue;
        const perBaseUnit = l.unit_cost_kobo / l.unit_factor;
        const receivedAt = new Date();

        await trx
          .insertInto('supplier_products')
          .values({ organization_id: auth.organizationId, supplier_id: r.supplier_id, product_id: l.product_id, last_unit_cost: perBaseUnit, last_received_at: receivedAt })
          .onConflict((oc) => oc.columns(['organization_id', 'supplier_id', 'product_id']).doUpdateSet({ last_unit_cost: perBaseUnit, last_received_at: receivedAt }))
          .execute();
      }
      if (!r.opening) {
        const billed = r.invoice_total_kobo ?? results.reduce((s, x) => s + x.costMinor, 0);
        await this.suppliers.addBill(trx, auth, { supplierId: r.supplier_id, amountMinor: billed, receiptId: id, invoiceNumber: r.invoice_number });
      }
    }

    await trx.updateTable('goods_receipts').set({ status: 'posted', decided_by: approvedBy, decided_at: new Date() }).where('id', '=', id).execute();
    await this.record(trx, id, 'posted', { approvedBy, valueMinor: results.reduce((s, x) => s + x.costMinor, 0) });
  }

  private async value(trx: Trx, id: string): Promise<number> {
    const r = await trx
      .selectFrom('goods_receipt_lines')
      .select(sql<number>`coalesce(sum(coalesce(unit_cost_kobo, 0) * (quantity + damaged_quantity)), 0)::bigint`.as('v'))
      .where('goods_receipt_id', '=', id)
      .executeTakeFirstOrThrow();
    return Number(r.v);
  }

  private async record(trx: Trx, id: string, change: string, extra: Record<string, unknown> = {}): Promise<void> {
    const r = await trx.selectFrom('goods_receipts').select(['number', 'supplier_name', 'location_id', 'opening']).where('id', '=', id).executeTakeFirstOrThrow();
    await this.events.record(trx, {
      type: EventTypes.GoodsReceived,
      aggregateType: 'goods_receipt',
      aggregateId: id,
      locationId: r.location_id,
      payload: { change, number: r.number, supplierName: r.supplier_name, opening: r.opening, ...extra },
    });
  }
}
