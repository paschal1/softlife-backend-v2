import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { sql, Transaction } from 'kysely';
import type { AuthContext } from '../../auth/auth.types';
import { decodeCursor, encodeCursor, likeEscape } from '../../common/pagination';
import type { DB } from '../../database/database.types';
import { TenantDatabase } from '../../database/tenant-database.service';
import { EventPublisher } from '../../events/event-publisher.service';
import { EventTypes } from '../../events/event-types';
import type {
  AdjustStockDto,
  ChangeConditionDto,
  ReceiveStockDto,
  StockLevelDto,
  StockLevelsQueryDto,
  StockMovementPageDto,
  StockMovementsQueryDto,
  StockOperationResultDto,
  TransferStockDto,
} from './dto/inventory.dto';
import { LedgerEntry, StockLedger } from './stock-ledger.service';
import { ApprovalPolicy } from '../approvals/approval-policy.service';
import type { SetBatchDetailsDto } from '../stock-control/dto/stock-control.dto';

type Trx = Transaction<DB>;

@Injectable()
export class InventoryService {
  constructor(
    private readonly tenantDb: TenantDatabase,
    private readonly ledger: StockLedger,
    private readonly events: EventPublisher,
    private readonly approvals: ApprovalPolicy,
  ) {}

  /** Stock arriving at a branch: a supplier delivery, or opening stock on go-live day. */
  async receive(auth: AuthContext, dto: ReceiveStockDto): Promise<StockOperationResultDto> {
    const approvedBy = await this.approvals.require(auth, 'receive_stock', dto.managerApproval);
    return this.tenantDb.transaction(async (trx) => {
      if (dto.id && (await this.ledger.batchExists(trx, dto.id))) return this.replay(trx, dto.id);
      const batchId = dto.id ?? this.ledger.newBatchId();

      const entries: LedgerEntry[] = [];
      for (const i of dto.items) {
        const { factor, product } = await this.unitOf(trx, i.productId, i.unitId);
        if (product.tracks_batches && !i.expiryDate) throw new BadRequestException(`${product.name} tracks expiry: enter the expiry date`);
        entries.push({
          productId: i.productId,
          locationId: dto.locationId,
          type: dto.opening ? 'opening' : 'purchase',
          quantityDelta: i.quantity * factor,
          unitCostMinor: i.unitCostMinor !== undefined && i.unitCostMinor !== null ? i.unitCostMinor / factor : null,
          reason: dto.note ?? null,
          lot: { batchNumber: i.batchNumber ?? null, expiryDate: i.expiryDate ?? null, supplierName: dto.supplierName ?? null },
        });
      }
      const items = await this.ledger.record(trx, entries, { organizationId: auth.organizationId, actorId: auth.userId, batchId });

      await this.events.record(trx, {
        type: EventTypes.StockReceived,
        aggregateType: 'stock_batch',
        aggregateId: batchId,
        locationId: dto.locationId,
        payload: {
          opening: dto.opening ?? false,
          supplierName: dto.supplierName?.trim() || null,
          approvedBy,
          note: dto.note?.trim() || null,
          valueMinor: items.reduce((sum, r) => sum + r.costMinor, 0),
          items: dto.items.map((i) => ({
            productId: i.productId,
            quantity: i.quantity,
            unitId: i.unitId ?? null,
            unitCostMinor: i.unitCostMinor ?? null,
            batchNumber: i.batchNumber ?? null,
            expiryDate: i.expiryDate ?? null,
          })),
        },
      });
      return { batchId, replayed: false, items };
    });
  }

  /** Wastage (write-offs, including damaged or quarantined batches), corrections and stock counts. */
  async adjust(auth: AuthContext, dto: AdjustStockDto): Promise<StockOperationResultDto> {
    const approvedBy = await this.approvals.require(auth, 'adjust_stock', dto.managerApproval);
    return this.tenantDb.transaction(async (trx) => {
      if (dto.id && (await this.ledger.batchExists(trx, dto.id))) return this.replay(trx, dto.id);
      const batchId = dto.id ?? this.ledger.newBatchId();
      const condition = dto.condition ?? 'available';
      if (condition !== 'available' && dto.kind !== 'wastage') throw new BadRequestException('Damaged or quarantined stock can only be written off');

      const product = await trx
        .selectFrom('products')
        .select(['id', 'name', 'unit', 'tracks_stock'])
        .where('id', '=', dto.productId)
        .executeTakeFirst();
      if (!product) throw new NotFoundException('Product not found');
      if (!product.tracks_stock) throw new BadRequestException(`${product.name} does not track stock`);

      const current = await this.currentQuantity(trx, dto.locationId, dto.productId);
      const delta =
        dto.kind === 'wastage' ? -dto.quantity! : dto.kind === 'correction' ? dto.quantityDelta! : dto.countedQuantity! - current;

      const items =
        delta === 0
          ? [{ productId: product.id, productName: product.name, unit: product.unit, locationId: dto.locationId, type: 'stock_count' as const, quantityDelta: 0, quantityAfter: current }]
          : await this.ledger.record(
              trx,
              [{ productId: dto.productId, locationId: dto.locationId, type: dto.kind, quantityDelta: delta, reason: dto.reason, condition, lotId: dto.batchId ?? null }],
              { organizationId: auth.organizationId, actorId: auth.userId, batchId },
            );

      // Recorded even when a count matched: "counted, no difference" is worth having in the audit trail.
      await this.events.record(trx, {
        type: EventTypes.StockAdjusted,
        aggregateType: 'product',
        aggregateId: dto.productId,
        locationId: dto.locationId,
        payload: {
          kind: dto.kind,
          condition,
          batchId: dto.batchId ?? null,
          reason: dto.reason.trim(),
          approvedBy,
          valueMinor: items.reduce((sum, r) => sum + ('costMinor' in r ? r.costMinor : 0), 0),
          before: { quantity: current },
          after: { quantity: condition === 'available' ? current + delta : current },
        },
      });
      return { batchId, replayed: false, items };
    });
  }

  /** Moves part of a batch between Available, Damaged and Quarantine. */
  async changeCondition(auth: AuthContext, dto: ChangeConditionDto): Promise<StockOperationResultDto> {
    if (dto.from === dto.to) throw new BadRequestException('Choose two different conditions');
    const approvedBy = await this.approvals.require(auth, 'adjust_stock', dto.managerApproval);
    return this.tenantDb.transaction(async (trx) => {
      if (dto.id && (await this.ledger.batchExists(trx, dto.id))) return this.replay(trx, dto.id);
      const batchId = dto.id ?? this.ledger.newBatchId();
      const { factor } = await this.unitOf(trx, dto.productId, dto.unitId);
      const quantity = dto.quantity * factor;
      const base = { productId: dto.productId, locationId: dto.locationId, type: 'condition_change' as const, lotId: dto.batchId, reason: dto.reason };
      const items = await this.ledger.record(
        trx,
        [
          { ...base, quantityDelta: -quantity, condition: dto.from },
          { ...base, quantityDelta: quantity, condition: dto.to },
        ],
        { organizationId: auth.organizationId, actorId: auth.userId, batchId },
      );
      await this.events.record(trx, {
        type: EventTypes.StockConditionChanged,
        aggregateType: 'product',
        aggregateId: dto.productId,
        locationId: dto.locationId,
        payload: { batchId: dto.batchId, from: dto.from, to: dto.to, quantity, reason: dto.reason.trim(), approvedBy },
      });
      return { batchId, replayed: false, items };
    });
  }

  /**
   * Moves stock between branches in one atomic step. Each batch keeps its number, expiry and
   * cost at the receiving branch (in-transit transfers come in phase 2).
   */
  async transfer(auth: AuthContext, dto: TransferStockDto): Promise<StockOperationResultDto> {
    if (dto.fromLocationId === dto.toLocationId) throw new BadRequestException('Choose two different branches');
    const approvedBy = await this.approvals.require(auth, 'transfer_stock', dto.managerApproval);

    return this.tenantDb.transaction(async (trx) => {
      if (dto.id && (await this.ledger.batchExists(trx, dto.id))) return this.replay(trx, dto.id);
      const batchId = dto.id ?? this.ledger.newBatchId();
      const reason = dto.note?.trim() || null;
      const options = { organizationId: auth.organizationId, actorId: auth.userId, batchId };

      const outs: LedgerEntry[] = [];
      for (const i of dto.items) {
        const { factor } = await this.unitOf(trx, i.productId, i.unitId);
        outs.push({ productId: i.productId, locationId: dto.fromLocationId, type: 'transfer_out', quantityDelta: -i.quantity * factor, lotId: i.batchId ?? null, reason });
      }
      const sent = await this.ledger.record(trx, outs, options);

      // The same batches arrive at the other branch, with their own details and cost.
      const lotIds = sent.flatMap((r) => r.lots.map((l) => l.lotId)).filter((id): id is string => !!id);
      const source = lotIds.length
        ? await trx.selectFrom('stock_lots').select(['id', 'batch_number', 'expiry_date', 'supplier_name']).where('id', 'in', lotIds).execute()
        : [];
      const ins: LedgerEntry[] = sent.flatMap((r) =>
        r.lots.map((l) => {
          const lot = source.find((x) => x.id === l.lotId);
          return {
            productId: r.productId,
            locationId: dto.toLocationId,
            type: 'transfer_in' as const,
            quantityDelta: l.quantity,
            unitCostMinor: l.costMinor / l.quantity,
            reason,
            lot: { batchNumber: lot?.batch_number ?? null, expiryDate: lot?.expiry_date ?? null, supplierName: lot?.supplier_name ?? null, originLotId: l.lotId },
          };
        }),
      );
      const received = await this.ledger.record(trx, ins, options);

      await this.events.record(trx, {
        type: EventTypes.StockTransferred,
        aggregateType: 'stock_batch',
        aggregateId: batchId,
        locationId: dto.fromLocationId,
        payload: {
          fromLocationId: dto.fromLocationId,
          toLocationId: dto.toLocationId,
          note: reason,
          approvedBy,
          valueMinor: sent.reduce((sum, r) => sum + r.costMinor, 0),
          items: dto.items.map((i) => ({ productId: i.productId, quantity: i.quantity, unitId: i.unitId ?? null, batchId: i.batchId ?? null })),
        },
      });
      return { batchId, replayed: false, items: [...sent, ...received] };
    });
  }

  /**
   * Starting stock (stock that existed before batches were tracked) has no batch or expiry.
   * Split it into the real batches on the shelf: it moves out of the starting lot into new lots
   * with their details, at the same cost. Available stock doesn't change.
   */
  async setBatchDetails(auth: AuthContext, lotId: string, dto: SetBatchDetailsDto): Promise<StockOperationResultDto> {
    return this.tenantDb.transaction(async (trx) => {
      const lot = await trx.selectFrom('stock_lots').selectAll().where('id', '=', lotId).executeTakeFirst();
      if (!lot) throw new NotFoundException('Batch not found');
      if (lot.source !== 'legacy' || lot.expiry_date !== null) throw new BadRequestException('Only starting stock without an expiry date can be given batch details');
      const held = await trx.selectFrom('stock_lot_levels').select('quantity').where('lot_id', '=', lotId).where('condition', '=', 'available').executeTakeFirst();
      const total = dto.batches.reduce((sum, b) => sum + b.quantity, 0);
      if (total > (held?.quantity ?? 0)) throw new BadRequestException(`The batches add up to ${total}, but this starting stock holds ${held?.quantity ?? 0}`);

      const batchId = this.ledger.newBatchId();
      const reason = 'Batch details set for starting stock';
      const items = await this.ledger.record(
        trx,
        [
          { productId: lot.product_id, locationId: lot.location_id, type: 'correction', quantityDelta: -total, lotId, reason },
          ...dto.batches.map((b) => ({
            productId: lot.product_id,
            locationId: lot.location_id,
            type: 'correction' as const,
            quantityDelta: b.quantity,
            unitCostMinor: Number(lot.unit_cost),
            reason,
            lot: { batchNumber: b.batchNumber ?? null, expiryDate: b.expiryDate },
          })),
        ],
        { organizationId: auth.organizationId, actorId: auth.userId, batchId },
      );
      await this.events.record(trx, {
        type: EventTypes.BatchDetailsSet,
        aggregateType: 'product',
        aggregateId: lot.product_id,
        locationId: lot.location_id,
        payload: { lotId, batches: dto.batches.map((b) => ({ quantity: b.quantity, batchNumber: b.batchNumber ?? null, expiryDate: b.expiryDate })) },
      });
      return { batchId, replayed: false, items };
    });
  }

  /** Base units in one of `unitId` (1 for the base unit), checking it belongs to the product. */
  private async unitOf(trx: Trx, productId: string, unitId?: string | null) {
    const product = await trx.selectFrom('products').select(['id', 'name', 'tracks_batches']).where('id', '=', productId).executeTakeFirst();
    if (!product) throw new NotFoundException('Product not found');
    if (!unitId) return { factor: 1, product };
    const unit = await trx.selectFrom('product_units').select(['factor', 'product_id']).where('id', '=', unitId).executeTakeFirst();
    if (!unit || unit.product_id !== productId) throw new BadRequestException(`That pack size doesn't belong to ${product.name}`);
    return { factor: unit.factor, product };
  }

  async levels(query: StockLevelsQueryDto): Promise<StockLevelDto[]> {
    const pattern = query.search?.trim() ? `%${likeEscape(query.search.trim())}%` : null;

    const rows = await this.tenantDb.transaction((trx) =>
      trx
        .selectFrom('products as p')
        .leftJoin(
          (eb) =>
            eb
              .selectFrom('stock_levels')
              .select(['product_id', sql<number>`sum(quantity)::bigint`.as('quantity')])
              .$if(!!query.locationId, (qb) => qb.where('location_id', '=', query.locationId!))
              .groupBy('product_id')
              .as('s'),
          (join) => join.onRef('s.product_id', '=', 'p.id'),
        )
        .select(['p.id', 'p.name', 'p.unit', 'p.category', 'p.reorder_level', 's.quantity'])
        .where('p.tracks_stock', '=', true)
        .where('p.is_active', '=', true)
        .$if(pattern !== null, (qb) => qb.where('p.name', 'ilike', pattern!))
        .orderBy('p.name')
        .execute(),
    );

    const levels = rows.map((r) => {
      const quantity = Number(r.quantity ?? 0);
      return {
        productId: r.id,
        productName: r.name,
        unit: r.unit,
        category: r.category,
        locationId: query.locationId ?? null,
        quantity,
        reorderLevel: r.reorder_level,
        isLow: r.reorder_level !== null && quantity <= r.reorder_level,
      };
    });
    return query.lowStockOnly === 'true' ? levels.filter((l) => l.isLow) : levels;
  }

  async movements(query: StockMovementsQueryDto): Promise<StockMovementPageDto> {
    const limit = query.limit ?? 50;
    const cursor = query.cursor ? decodeCursor(query.cursor, 2) : null;

    const rows = await this.tenantDb.transaction((trx) =>
      trx
        .selectFrom('stock_movements as m')
        .innerJoin('products as p', 'p.id', 'm.product_id')
        .innerJoin('locations as l', 'l.id', 'm.location_id')
        .leftJoin('users as u', 'u.id', 'm.created_by')
        .selectAll('m')
        .select(['p.name as product_name', 'l.name as location_name', 'u.full_name as created_by_name'])
        .$if(!!query.productId, (qb) => qb.where('m.product_id', '=', query.productId!))
        .$if(!!query.locationId, (qb) => qb.where('m.location_id', '=', query.locationId!))
        .$if(!!query.type, (qb) => qb.where('m.type', '=', query.type!))
        .$if(!!query.from, (qb) => qb.where('m.created_at', '>=', new Date(query.from!)))
        .$if(!!query.to, (qb) => qb.where('m.created_at', '<', new Date(query.to!)))
        .$if(cursor !== null, (qb) =>
          qb.where(sql<boolean>`(m.created_at, m.id) < (${new Date(cursor![0]!)}, ${cursor![1]!})`),
        )
        .orderBy('m.created_at', 'desc')
        .orderBy('m.id', 'desc')
        .limit(limit + 1)
        .execute(),
    );

    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return {
      items: page.map((r) => ({
        id: r.id,
        batchId: r.batch_id,
        productId: r.product_id,
        productName: r.product_name,
        locationId: r.location_id,
        locationName: r.location_name,
        type: r.type,
        quantityDelta: r.quantity_delta,
        unitCostMinor: r.unit_cost_kobo,
        reason: r.reason,
        referenceType: r.reference_type,
        referenceId: r.reference_id,
        createdById: r.created_by,
        createdByName: r.created_by_name,
        createdAt: r.created_at,
      })),
      nextCursor: rows.length > limit && last ? encodeCursor([last.created_at.toISOString(), last.id]) : null,
    };
  }

  private async currentQuantity(trx: Trx, locationId: string, productId: string): Promise<number> {
    const level = await trx
      .selectFrom('stock_levels')
      .select('quantity')
      .where('location_id', '=', locationId)
      .where('product_id', '=', productId)
      .executeTakeFirst();
    return level?.quantity ?? 0;
  }

  /** A retried request: describe what the original recorded, with today's quantities. */
  private async replay(trx: Trx, batchId: string): Promise<StockOperationResultDto> {
    const rows = await trx
      .selectFrom('stock_movements as m')
      .innerJoin('products as p', 'p.id', 'm.product_id')
      .leftJoin('stock_levels as s', (join) =>
        join.onRef('s.product_id', '=', 'm.product_id').onRef('s.location_id', '=', 'm.location_id'),
      )
      .select(['m.product_id', 'p.name', 'p.unit', 'm.location_id', 'm.type', 'm.quantity_delta', 's.quantity'])
      .where('m.batch_id', '=', batchId)
      .execute();
    return {
      batchId,
      replayed: true,
      items: rows.map((r) => ({
        productId: r.product_id,
        productName: r.name,
        unit: r.unit,
        locationId: r.location_id,
        type: r.type,
        quantityDelta: r.quantity_delta,
        quantityAfter: r.quantity ?? 0,
      })),
    };
  }
}
