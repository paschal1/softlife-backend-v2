import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import type { AuthContext } from '../../auth/auth.types';
import { nextDocumentNumber } from '../../common/db/document-numbers';
import { uuidv7 } from '../../common/ids/uuidv7';
import type { DB, PurchaseOrderStatus } from '../../database/database.types';
import { TenantDatabase } from '../../database/tenant-database.service';
import { EventPublisher } from '../../events/event-publisher.service';
import { EventTypes } from '../../events/event-types';
import { DocumentApproval } from '../approvals/document-approval.service';
import type {
  CreatePurchaseOrderDto,
  PurchaseOrderDto,
  PurchaseOrderLineInputDto,
  PurchaseOrderQueryDto,
  SuggestedLineDto,
  SuggestionQueryDto,
  UpdatePurchaseOrderDto,
} from './dto/procurement.dto';

type Trx = Transaction<DB>;

/** Purchase orders: draft → (pending approval) → approved → sent → partly received → received. */
@Injectable()
export class PurchaseOrdersService {
  constructor(
    private readonly tenantDb: TenantDatabase,
    private readonly events: EventPublisher,
    private readonly approval: DocumentApproval,
  ) {}

  async create(auth: AuthContext, dto: CreatePurchaseOrderDto): Promise<PurchaseOrderDto> {
    const id = dto.id ?? uuidv7();
    await this.tenantDb.transaction(async (trx) => {
      if (await trx.selectFrom('purchase_orders').select('id').where('id', '=', id).executeTakeFirst()) return;
      const supplier = await trx.selectFrom('suppliers').select(['id', 'is_active']).where('id', '=', dto.supplierId).executeTakeFirst();
      if (!supplier?.is_active) throw new BadRequestException('Choose an active supplier');
      await trx
        .insertInto('purchase_orders')
        .values({
          id,
          organization_id: auth.organizationId,
          number: await nextDocumentNumber(trx, auth.organizationId, 'purchase_order'),
          supplier_id: dto.supplierId,
          location_id: dto.locationId,
          status: 'draft',
          expected_date: dto.expectedDate ?? null,
          note: dto.note?.trim() || null,
          created_by: auth.userId,
          submitted_at: null,
          decided_by: null,
          decided_at: null,
          decision_note: null,
          sent_at: null,
          closed_at: null,
        })
        .execute();
      await this.writeLines(trx, auth, id, dto.supplierId, dto.lines);
      await this.record(trx, id, 'created');
    });
    return dto.submit ? this.submit(auth, id, dto.managerApproval) : this.get(id);
  }

  async update(auth: AuthContext, id: string, dto: UpdatePurchaseOrderDto): Promise<PurchaseOrderDto> {
    await this.tenantDb.transaction(async (trx) => {
      const po = await this.lock(trx, id);
      if (po.status !== 'draft' && po.status !== 'rejected') throw new ConflictException('Only drafts and rejected orders can be edited');
      await trx
        .updateTable('purchase_orders')
        .set({
          ...(dto.expectedDate !== undefined ? { expected_date: dto.expectedDate } : {}),
          ...(dto.note !== undefined ? { note: dto.note?.trim() || null } : {}),
          status: 'draft',
        })
        .where('id', '=', id)
        .execute();
      if (dto.lines) {
        await trx.deleteFrom('purchase_order_lines').where('purchase_order_id', '=', id).execute();
        await this.writeLines(trx, auth, id, po.supplier_id, dto.lines);
      }
      await this.record(trx, id, 'edited');
    });
    return this.get(id);
  }

  /** Approved straight away when the rules allow (or a manager's PIN is given), else queued. */
  async submit(auth: AuthContext, id: string, pin?: { userId: string; pin: string }): Promise<PurchaseOrderDto> {
    const total = await this.tenantDb.transaction(async (trx) => this.total(trx, id));
    const decision = await this.approval.atSubmit(auth, 'purchase_order', pin, { amountMinor: total });
    await this.tenantDb.transaction(async (trx) => {
      const po = await this.lock(trx, id);
      if (po.status !== 'draft' && po.status !== 'rejected') throw new ConflictException(`This order is already ${po.status.replace(/_/g, ' ')}`);
      await trx
        .updateTable('purchase_orders')
        .set({
          status: decision.post ? 'approved' : 'pending_approval',
          submitted_at: new Date(),
          decided_by: decision.approvedBy,
          decided_at: decision.post ? new Date() : null,
          decision_note: null,
        })
        .where('id', '=', id)
        .execute();
      await this.record(trx, id, decision.post ? 'approved' : 'submitted', { approvedBy: decision.approvedBy });
      if (!decision.post) await this.requestApproval(trx, id, total);
    });
    return this.get(id);
  }

  async decide(auth: AuthContext, id: string, approve: boolean, note?: string): Promise<PurchaseOrderDto> {
    await this.tenantDb.transaction(async (trx) => {
      const po = await this.lock(trx, id);
      if (po.status !== 'pending_approval') throw new ConflictException('This order is not waiting for approval');
      this.approval.assertCanDecide(auth, 'purchase_order', po.created_by);
      if (!approve && !note?.trim()) throw new BadRequestException('Say why it was rejected');
      await trx
        .updateTable('purchase_orders')
        .set({ status: approve ? 'approved' : 'rejected', decided_by: auth.userId, decided_at: new Date(), decision_note: note?.trim() || null })
        .where('id', '=', id)
        .execute();
      await this.record(trx, id, approve ? 'approved' : 'rejected', { note: note ?? null });
    });
    return this.get(id);
  }

  async markSent(auth: AuthContext, id: string): Promise<PurchaseOrderDto> {
    return this.transition(id, ['approved'], 'sent', { sent_at: new Date() });
  }

  async cancel(auth: AuthContext, id: string): Promise<PurchaseOrderDto> {
    await this.tenantDb.transaction(async (trx) => {
      const po = await this.lock(trx, id);
      const received = await trx.selectFrom('purchase_order_lines').select(sql<number>`coalesce(sum(received_quantity), 0)::int`.as('n')).where('purchase_order_id', '=', id).executeTakeFirstOrThrow();
      if (['received', 'closed_short', 'cancelled'].includes(po.status) || Number(received.n) > 0) {
        throw new ConflictException(Number(received.n) > 0 ? 'Goods have arrived on this order: close it short instead' : `This order is already ${po.status.replace(/_/g, ' ')}`);
      }
      await trx.updateTable('purchase_orders').set({ status: 'cancelled', closed_at: new Date() }).where('id', '=', id).execute();
      await this.record(trx, id, 'cancelled');
    });
    return this.get(id);
  }

  /** The rest isn't coming: finish the order with what arrived. */
  async closeShort(auth: AuthContext, id: string): Promise<PurchaseOrderDto> {
    return this.transition(id, ['partially_received'], 'closed_short', { closed_at: new Date() });
  }

  async list(q: PurchaseOrderQueryDto): Promise<PurchaseOrderDto[]> {
    const ids = await this.tenantDb.transaction((trx) =>
      trx
        .selectFrom('purchase_orders')
        .select('id')
        .$if(!!q.status, (qb) => qb.where('status', '=', q.status!))
        .$if(!!q.supplierId, (qb) => qb.where('supplier_id', '=', q.supplierId!))
        .orderBy('created_at', 'desc')
        .limit(200)
        .execute(),
    );
    return this.tenantDb.transaction((trx) => this.load(trx, ids.map((r) => r.id)));
  }

  async get(id: string): Promise<PurchaseOrderDto> {
    const [po] = await this.tenantDb.transaction((trx) => this.load(trx, [id]));
    if (!po) throw new NotFoundException('Purchase order not found');
    return po;
  }

  /** "Create from low stock": items at or below reorder level at a branch, with suggested quantities. */
  async suggestions(q: SuggestionQueryDto): Promise<SuggestedLineDto[]> {
    return this.tenantDb.transaction(async (trx) => {
      const rows = await trx
        .selectFrom('products as p')
        .leftJoin('stock_levels as s', (join) => join.onRef('s.product_id', '=', 'p.id').on('s.location_id', '=', q.locationId))
        .leftJoin('product_units as u', 'u.id', 'p.purchase_unit_id')
        .$if(!!q.supplierId, (qb) =>
          qb.leftJoin('supplier_products as sp', (join) => join.onRef('sp.product_id', '=', 'p.id').on('sp.supplier_id', '=', q.supplierId!)),
        )
        .select([
          'p.id', 'p.name', 'p.unit', 'p.reorder_level', 'p.cost_price_kobo', 'u.id as unit_id', 'u.name as unit_name', 'u.factor',
          sql<number>`coalesce(s.quantity, 0)::int`.as('available'),
          ...(q.supplierId ? [sql<string | null>`sp.last_unit_cost::text`.as('last_cost')] : [sql<string | null>`null`.as('last_cost')]),
        ])
        .where('p.is_active', '=', true)
        .where('p.is_purchasable', '=', true)
        .where('p.tracks_stock', '=', true)
        .where('p.reorder_level', 'is not', null)
        .where(sql<boolean>`coalesce(s.quantity, 0) <= p.reorder_level`)
        .orderBy('p.name')
        .execute();
      return rows.map((r) => {
        const factor = r.factor ?? 1;
        const needed = Math.max(1, (r.reorder_level ?? 0) * 2 - r.available);
        const baseCost = r.last_cost !== null ? Number(r.last_cost) : r.cost_price_kobo;
        return {
          productId: r.id,
          productName: r.name,
          available: r.available,
          reorderLevel: r.reorder_level ?? 0,
          unitId: r.unit_id,
          unitName: r.unit_name ?? r.unit,
          quantity: Math.ceil(needed / factor),
          unitPriceMinor: baseCost ? Math.round(baseCost * factor) : null,
        };
      });
    });
  }

  // ─── Internals ─────────────────────────────────────────────────────────────────

  private async writeLines(trx: Trx, auth: AuthContext, poId: string, supplierId: string, lines: PurchaseOrderLineInputDto[]): Promise<void> {
    const products = await trx
      .selectFrom('products')
      .select(['id', 'name', 'unit', 'is_purchasable', 'purchase_unit_id', 'cost_price_kobo'])
      .where('id', 'in', [...new Set(lines.map((l) => l.productId))])
      .execute();
    const unitIds = [...new Set([...lines.map((l) => l.unitId), ...products.map((p) => p.purchase_unit_id)].filter((u): u is string => !!u))];
    const units = unitIds.length ? await trx.selectFrom('product_units').selectAll().where('id', 'in', unitIds).execute() : [];
    const lastCosts = await trx.selectFrom('supplier_products').select(['product_id', 'last_unit_cost']).where('supplier_id', '=', supplierId).execute();

    await trx
      .insertInto('purchase_order_lines')
      .values(
        lines.map((l, i) => {
          const p = products.find((x) => x.id === l.productId);
          if (!p) throw new BadRequestException('Unknown product');
          if (!p.is_purchasable) throw new BadRequestException(`${p.name} isn't bought from suppliers`);
          const unit = units.find((u) => u.id === (l.unitId ?? p.purchase_unit_id));
          if (l.unitId && unit?.product_id !== p.id) throw new BadRequestException(`That pack size doesn't belong to ${p.name}`);
          const factor = unit?.factor ?? 1;
          const lastBase = lastCosts.find((c) => c.product_id === p.id)?.last_unit_cost;
          const price = l.unitPriceMinor ?? Math.round((lastBase !== null && lastBase !== undefined ? Number(lastBase) : p.cost_price_kobo) * factor);
          return {
            id: uuidv7(),
            organization_id: auth.organizationId,
            purchase_order_id: poId,
            line_no: i + 1,
            product_id: p.id,
            product_unit_id: unit?.id ?? null,
            unit_name: unit?.name ?? p.unit,
            unit_factor: factor,
            quantity: l.quantity,
            unit_price_kobo: price,
          };
        }),
      )
      .execute();
  }

  private async transition(id: string, from: PurchaseOrderStatus[], to: PurchaseOrderStatus, extra: Record<string, unknown>): Promise<PurchaseOrderDto> {
    await this.tenantDb.transaction(async (trx) => {
      const po = await this.lock(trx, id);
      if (!from.includes(po.status)) throw new ConflictException(`This order is ${po.status.replace(/_/g, ' ')}`);
      await trx.updateTable('purchase_orders').set({ status: to, ...extra }).where('id', '=', id).execute();
      await this.record(trx, id, to);
    });
    return this.get(id);
  }

  private async lock(trx: Trx, id: string) {
    const po = await trx.selectFrom('purchase_orders').selectAll().where('id', '=', id).forUpdate().executeTakeFirst();
    if (!po) throw new NotFoundException('Purchase order not found');
    return po;
  }

  private async total(trx: Trx, id: string): Promise<number> {
    const r = await trx.selectFrom('purchase_order_lines').select(sql<number>`coalesce(sum(quantity * unit_price_kobo), 0)::bigint`.as('t')).where('purchase_order_id', '=', id).executeTakeFirstOrThrow();
    return Number(r.t);
  }

  private async record(trx: Trx, id: string, change: string, extra: Record<string, unknown> = {}): Promise<void> {
    const po = await trx.selectFrom('purchase_orders as o').innerJoin('suppliers as s', 's.id', 'o.supplier_id').select(['o.number', 's.name', 'o.status', 'o.location_id']).where('o.id', '=', id).executeTakeFirstOrThrow();
    await this.events.record(trx, {
      type: EventTypes.PurchaseOrderChanged,
      aggregateType: 'purchase_order',
      aggregateId: id,
      locationId: po.location_id,
      payload: { change, number: po.number, supplierName: po.name, status: po.status, totalMinor: await this.total(trx, id), ...extra },
    });
  }

  private async requestApproval(trx: Trx, id: string, total: number): Promise<void> {
    const po = await trx.selectFrom('purchase_orders as o').innerJoin('suppliers as s', 's.id', 'o.supplier_id').select(['o.number', 's.name']).where('o.id', '=', id).executeTakeFirstOrThrow();
    await this.events.record(trx, {
      type: EventTypes.ApprovalRequested,
      aggregateType: 'purchase_order',
      aggregateId: id,
      payload: { kind: 'purchase_order', title: `Purchase order #${po.number} to ${po.name}`, valueMinor: total },
    });
  }

  private async load(trx: Trx, ids: string[]): Promise<PurchaseOrderDto[]> {
    if (ids.length === 0) return [];
    const orders = await trx
      .selectFrom('purchase_orders as o')
      .innerJoin('suppliers as s', 's.id', 'o.supplier_id')
      .innerJoin('locations as l', 'l.id', 'o.location_id')
      .selectAll('o')
      .select(['s.name as supplier_name', 'l.name as location_name'])
      .where('o.id', 'in', ids)
      .execute();
    const lines = await trx
      .selectFrom('purchase_order_lines as pl')
      .innerJoin('products as p', 'p.id', 'pl.product_id')
      .selectAll('pl')
      .select('p.name as product_name')
      .where('pl.purchase_order_id', 'in', ids)
      .orderBy('pl.line_no')
      .execute();
    return ids
      .map((id) => orders.find((o) => o.id === id))
      .filter((o): o is (typeof orders)[number] => !!o)
      .map((o) => {
        const mine = lines.filter((l) => l.purchase_order_id === o.id);
        return {
          id: o.id,
          number: o.number,
          supplierId: o.supplier_id,
          supplierName: o.supplier_name,
          locationId: o.location_id,
          locationName: o.location_name,
          status: o.status,
          expectedDate: o.expected_date,
          note: o.note,
          totalMinor: mine.reduce((s, l) => s + l.quantity * l.unit_price_kobo, 0),
          createdBy: o.created_by,
          createdAt: o.created_at,
          submittedAt: o.submitted_at,
          decidedBy: o.decided_by,
          decisionNote: o.decision_note,
          sentAt: o.sent_at,
          lines: mine.map((l) => ({
            id: l.id,
            lineNo: l.line_no,
            productId: l.product_id,
            productName: l.product_name,
            unitId: l.product_unit_id,
            unitName: l.unit_name,
            unitFactor: l.unit_factor,
            quantity: l.quantity,
            unitPriceMinor: l.unit_price_kobo,
            lineTotalMinor: l.quantity * l.unit_price_kobo,
            receivedQuantity: l.received_quantity,
          })),
        };
      });
  }
}
