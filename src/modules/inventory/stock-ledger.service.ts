import { BadRequestException, ConflictException, HttpException, HttpStatus, Injectable, NotFoundException } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import { PG_CHECK_VIOLATION, PG_FOREIGN_KEY_VIOLATION, pgErrorCode } from '../../common/db/pg-errors';
import { uuidv7 } from '../../common/ids/uuidv7';
import type { DB, LotSource, StockCondition, StockMovementType } from '../../database/database.types';
import { EventPublisher } from '../../events/event-publisher.service';
import { EventTypes } from '../../events/event-types';
import { localParts } from '../../jobs/local-time';
import { allocate, orderLots, weightedAverage, type LotStock } from './lots';
import { crossedReorderLevel, directionError } from './movement-rules';

export interface LedgerEntry {
  productId: string;
  locationId: string;
  type: StockMovementType;
  /** Signed, in BASE units. */
  quantityDelta: number;
  /** Stock in: cost per base unit (may be fractional). Omitted = the current average cost. */
  unitCostMinor?: number | null;
  reason?: string | null;
  referenceType?: string | null;
  referenceId?: string | null;
  /** Which condition this movement is in. Default 'available'. */
  condition?: StockCondition;
  /** Stock out: take from this lot first. Stock in: put back into this lot (no new lot). */
  lotId?: string | null;
  /** Stock in that creates a lot: its details. */
  lot?: { batchNumber?: string | null; expiryDate?: string | null; supplierName?: string | null; originLotId?: string | null };
}

export interface LedgerOptions {
  organizationId: string;
  actorId: string | null;
  /** Groups the rows of one operation; retrying with the same batchId is a no-op. */
  batchId: string;
  /** Sales may drive stock below zero (records are imperfect; never block a paying customer). Manual operations may not. */
  allowNegative?: boolean;
  /** Offline sales already happened: take expired stock if that's all there is (and report it). Default: refuse it. */
  acceptExpired?: boolean;
}

export interface LotTaken {
  lotId: string | null;
  quantity: number;
  costMinor: number;
}

export interface LedgerResult {
  productId: string;
  productName: string;
  unit: string;
  locationId: string;
  type: StockMovementType;
  quantityDelta: number;
  quantityAfter: number;
  /** Total cost of this movement (stock out: cost of goods; stock in: value added). */
  costMinor: number;
  lots: LotTaken[];
  /** Offline sales only: expired stock was sold. */
  usedExpired: boolean;
}

const LOT_SOURCE: Partial<Record<StockMovementType, LotSource>> = {
  opening: 'opening',
  purchase: 'purchase',
  transfer_in: 'transfer',
  sale_reversal: 'return',
  delivery_return: 'return',
  correction: 'adjustment',
  stock_count: 'adjustment',
};

/** Stock in at a new cost moves the average; returns and corrections come back at existing cost. */
const MOVES_AVERAGE = new Set<StockMovementType>(['opening', 'purchase']);
/** These never take expired stock (unless named, or an offline sale that already happened). */
const AVOIDS_EXPIRED = new Set<StockMovementType>(['sale', 'transfer_out', 'job_use']);

/**
 * The ONLY way any module changes stock. Call it inside your own transaction: the movements
 * commit or roll back together with whatever caused them. Every movement names the lot it
 * touched; the database keeps lot and branch quantities in step.
 */
@Injectable()
export class StockLedger {
  constructor(private readonly events: EventPublisher) {}

  async batchExists(trx: Transaction<DB>, batchId: string): Promise<boolean> {
    const row = await trx.selectFrom('stock_movements').select('id').where('batch_id', '=', batchId).limit(1).executeTakeFirst();
    return row !== undefined;
  }

  async record(trx: Transaction<DB>, entries: LedgerEntry[], options: LedgerOptions): Promise<LedgerResult[]> {
    const merged = mergeEntries(entries);
    if (merged.length === 0) return [];
    for (const e of merged) {
      const problem = directionError(e.type, e.quantityDelta);
      if (problem) throw new BadRequestException(problem);
    }

    const productIds = [...new Set(merged.map((e) => e.productId))];
    const products = await trx
      .selectFrom('products')
      .select(['id', 'name', 'unit', 'tracks_stock', 'tracks_batches', 'reorder_level', 'average_cost', 'cost_price_kobo'])
      .where('id', 'in', productIds)
      .forUpdate() // the average cost changes under this lock
      .execute();
    const productById = new Map(products.map((p) => [p.id, { ...p, average: Number(p.average_cost) || p.cost_price_kobo }]));
    for (const id of productIds) {
      const product = productById.get(id);
      if (!product) throw new NotFoundException(`Product ${id} not found`);
      if (!product.tracks_stock) throw new BadRequestException(`${product.name} does not track stock`);
    }
    const org = await trx.selectFrom('organizations').select(['costing_method', 'timezone']).executeTakeFirstOrThrow();
    const today = localParts(new Date(), org.timezone).date;

    type Row = { entry: LedgerEntry; lotId: string | null; quantity: number; costMinor: number; unitCost: number | null };
    const rows: Row[] = [];
    const usedExpired = new Set<LedgerEntry>();

    for (const e of merged) {
      const product = productById.get(e.productId)!;
      const condition = e.condition ?? 'available';

      if (e.quantityDelta > 0) {
        // ── Stock in ──────────────────────────────────────────────────────────
        let unitCost = e.unitCostMinor ?? null;
        let lotId = e.lotId ?? null;
        if (lotId) {
          const lot = await trx.selectFrom('stock_lots').select(['unit_cost', 'product_id', 'location_id']).where('id', '=', lotId).executeTakeFirst();
          if (!lot || lot.product_id !== e.productId || lot.location_id !== e.locationId) throw new BadRequestException('That batch is not this product at this branch');
          unitCost ??= Number(lot.unit_cost);
        } else {
          if (e.type === 'condition_change') throw new BadRequestException('Moving stock between conditions needs a batch');
          unitCost ??= product.average;
          lotId = uuidv7();
          await trx
            .insertInto('stock_lots')
            .values({
              id: lotId,
              organization_id: options.organizationId,
              product_id: e.productId,
              location_id: e.locationId,
              batch_number: e.lot?.batchNumber?.trim() || null,
              expiry_date: e.lot?.expiryDate ?? null,
              unit_cost: unitCost,
              received_quantity: e.quantityDelta,
              source: LOT_SOURCE[e.type] ?? 'adjustment',
              origin_lot_id: e.lot?.originLotId ?? null,
              supplier_name: e.lot?.supplierName?.trim() || null,
            })
            .execute();
        }
        if (MOVES_AVERAGE.has(e.type)) {
          const onHand = await this.onHandEverywhere(trx, e.productId);
          product.average = weightedAverage(product.average, onHand, e.quantityDelta, unitCost);
          await trx
            .updateTable('products')
            .set({ average_cost: product.average.toFixed(6), cost_price_kobo: Math.round(unitCost) })
            .where('id', '=', e.productId)
            .execute();
        }
        rows.push({ entry: e, lotId, quantity: e.quantityDelta, costMinor: Math.round(unitCost * e.quantityDelta), unitCost });
        continue;
      }

      // ── Stock out: take from lots ─────────────────────────────────────────
      const held = await trx
        .selectFrom('stock_lot_levels as v')
        .innerJoin('stock_lots as l', 'l.id', 'v.lot_id')
        .select(['l.id', 'v.quantity', 'l.expiry_date', 'l.received_at', 'l.unit_cost'])
        .where('l.product_id', '=', e.productId)
        .where('l.location_id', '=', e.locationId)
        .where('v.condition', '=', condition)
        .where('v.quantity', '>', 0)
        .forUpdate()
        .execute();
      const lots: LotStock[] = held.map((l) => ({ id: l.id, quantity: l.quantity, expiryDate: l.expiry_date, receivedAt: l.received_at, unitCost: Number(l.unit_cost) }));
      if (e.lotId && !lots.some((l) => l.id === e.lotId)) throw new BadRequestException(`That batch of ${product.name} has no ${condition} stock here`);

      const ordered = orderLots(lots, { batched: product.tracks_batches, method: org.costing_method, preferLotId: e.lotId });
      const expired = AVOIDS_EXPIRED.has(e.type) ? (e.type === 'sale' && options.acceptExpired ? 'last' : 'skip') : 'normal';
      const taken = allocate(-e.quantityDelta, ordered, { method: org.costing_method, averageCost: product.average, today, expired, preferLotId: e.lotId });

      if (taken.blockedByExpiry > 0) {
        throw new HttpException(
          {
            statusCode: HttpStatus.CONFLICT,
            error: 'EXPIRED_STOCK',
            message: `${product.name}: ${taken.blockedByExpiry} ${product.unit} in stock here have expired and can't be ${e.type === 'sale' ? 'sold' : 'moved'}. Remove them from the shelf.`,
            productId: e.productId,
            expiredQuantity: taken.blockedByExpiry,
          },
          HttpStatus.CONFLICT,
        );
      }
      if (taken.usedExpired) usedExpired.add(e);
      for (const a of taken.allocations) {
        if (a.lotId === null && condition !== 'available') throw new BadRequestException(`Not enough ${condition} ${product.name} here`);
        rows.push({ entry: e, lotId: a.lotId, quantity: -a.quantity, costMinor: a.costMinor, unitCost: null });
      }
    }

    try {
      await trx
        .insertInto('stock_movements')
        .values(
          rows.map((r) => ({
            id: uuidv7(),
            organization_id: options.organizationId,
            batch_id: options.batchId,
            product_id: r.entry.productId,
            location_id: r.entry.locationId,
            type: r.entry.type,
            quantity_delta: r.quantity,
            unit_cost_kobo: r.unitCost === null ? null : Math.round(r.unitCost),
            cost_kobo: r.costMinor,
            lot_id: r.lotId,
            condition: r.entry.condition ?? 'available',
            reason: r.entry.reason?.trim() || null,
            reference_type: r.entry.referenceType ?? null,
            reference_id: r.entry.referenceId ?? null,
            created_by: options.actorId,
          })),
        )
        .execute();
    } catch (err) {
      const code = pgErrorCode(err);
      if (code === PG_FOREIGN_KEY_VIOLATION) throw new BadRequestException('Unknown location');
      if (code === PG_CHECK_VIOLATION) throw new ConflictException('Stock changed while this was being recorded. Please try again.');
      throw err;
    }

    // The trigger has applied every row; our upserts hold the row locks until commit,
    // so "after − this batch's net change" is exactly the quantity before this batch.
    const pairs = new Map<string, { productId: string; locationId: string; net: number }>();
    for (const e of merged) {
      if ((e.condition ?? 'available') !== 'available') continue;
      const key = `${e.locationId}:${e.productId}`;
      const pair = pairs.get(key) ?? { productId: e.productId, locationId: e.locationId, net: 0 };
      pair.net += e.quantityDelta;
      pairs.set(key, pair);
    }
    const levels = await trx
      .selectFrom('stock_levels')
      .select(['location_id', 'product_id', 'quantity'])
      .where('product_id', 'in', productIds)
      .where('location_id', 'in', [...new Set(merged.map((e) => e.locationId))])
      .execute();
    const quantityAfter = new Map(levels.map((l) => [`${l.location_id}:${l.product_id}`, l.quantity]));

    for (const [key, pair] of pairs) {
      const after = quantityAfter.get(key) ?? 0;
      const before = after - pair.net;
      const product = productById.get(pair.productId)!;
      if (after < 0 && !options.allowNegative) {
        throw new BadRequestException(`Not enough ${product.name} in stock: this would leave ${after} ${product.unit}. Current stock is ${before}.`);
      }
      if (crossedReorderLevel(before, after, product.reorder_level)) {
        await this.events.record(trx, {
          organizationId: options.organizationId,
          actorId: options.actorId,
          locationId: pair.locationId,
          type: EventTypes.ThresholdCrossed,
          aggregateType: 'product',
          aggregateId: pair.productId,
          payload: { rule: 'low_stock', productName: product.name, locationId: pair.locationId, quantity: after, reorderLevel: product.reorder_level },
        });
      }
    }

    return merged.map((e) => {
      const product = productById.get(e.productId)!;
      const mine = rows.filter((r) => r.entry === e);
      return {
        productId: e.productId,
        productName: product.name,
        unit: product.unit,
        locationId: e.locationId,
        type: e.type,
        quantityDelta: e.quantityDelta,
        quantityAfter: quantityAfter.get(`${e.locationId}:${e.productId}`) ?? 0,
        costMinor: mine.reduce((s, r) => s + r.costMinor, 0),
        lots: mine.map((r) => ({ lotId: r.lotId, quantity: Math.abs(r.quantity), costMinor: r.costMinor })),
        usedExpired: usedExpired.has(e),
      };
    });
  }

  newBatchId(): string {
    return uuidv7();
  }

  /** Available stock of a product across every branch (for the weighted average). */
  private async onHandEverywhere(trx: Transaction<DB>, productId: string): Promise<number> {
    const row = await trx
      .selectFrom('stock_levels')
      .select(sql<number>`coalesce(sum(quantity), 0)::int`.as('q'))
      .where('product_id', '=', productId)
      .executeTakeFirst();
    return Number(row?.q ?? 0);
  }
}

/** One entry per (product, location, type, condition, lot) per batch. */
function mergeEntries(entries: LedgerEntry[]): LedgerEntry[] {
  const byKey = new Map<string, LedgerEntry>();
  for (const e of entries) {
    // Stock in that creates its own lot (with batch details) is never merged with another.
    const key = e.quantityDelta > 0 && !e.lotId && e.lot ? uuidv7() : `${e.productId}:${e.locationId}:${e.type}:${e.condition ?? 'available'}:${e.lotId ?? ''}`;
    const existing = byKey.get(key);
    if (existing) existing.quantityDelta += e.quantityDelta;
    else byKey.set(key, { ...e });
  }
  return [...byKey.values()].filter((e) => e.quantityDelta !== 0);
}
