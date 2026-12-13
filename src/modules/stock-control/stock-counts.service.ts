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
import { StockLedger } from '../inventory/stock-ledger.service';
import { countCorrection, expectedWhenCounted } from './counting';
import type { CountQueryDto, RecordCountsDto, StartCountDto, StockCountDto } from './dto/stock-control.dto';

type Trx = Transaction<DB>;

/**
 * Stock counts: start, count on phones (blind by default, offline-friendly), review, submit.
 * Each line remembers when it was counted, so sales during the count never show as variance.
 */
@Injectable()
export class StockCountsService {
  constructor(
    private readonly tenantDb: TenantDatabase,
    private readonly events: EventPublisher,
    private readonly approval: DocumentApproval,
    private readonly ledger: StockLedger,
  ) {}

  async start(auth: AuthContext, dto: StartCountDto): Promise<StockCountDto> {
    const id = dto.id ?? uuidv7();
    if (dto.scope === 'categories' && !dto.categories?.length) throw new BadRequestException('Choose at least one category');
    if (dto.scope === 'products' && !dto.productIds?.length) throw new BadRequestException('Choose at least one item');
    await this.tenantDb.transaction(async (trx) => {
      if (await trx.selectFrom('stock_counts').select('id').where('id', '=', id).executeTakeFirst()) return;
      const products = await trx
        .selectFrom('products as p')
        .leftJoin('stock_levels as s', (join) => join.onRef('s.product_id', '=', 'p.id').on('s.location_id', '=', dto.locationId))
        .select(['p.id', sql<number>`coalesce(s.quantity, 0)::int`.as('quantity')])
        .where('p.tracks_stock', '=', true)
        .where('p.is_active', '=', true)
        .$if(dto.scope === 'categories', (qb) => qb.where('p.category', 'in', dto.categories!))
        .$if(dto.scope === 'products', (qb) => qb.where('p.id', 'in', dto.productIds!))
        .execute();
      if (products.length === 0) throw new BadRequestException('Nothing to count in that scope');
      await trx
        .insertInto('stock_counts')
        .values({
          id,
          organization_id: auth.organizationId,
          number: await nextDocumentNumber(trx, auth.organizationId, 'stock_count'),
          location_id: dto.locationId,
          scope: dto.scope,
          categories: dto.scope === 'categories' ? dto.categories! : [],
          blind: dto.blind ?? true,
          status: 'counting',
          note: dto.note?.trim() || null,
          started_by: auth.userId,
          submitted_at: null,
          decided_by: null,
          decided_at: null,
          decision_note: null,
        })
        .execute();
      await trx
        .insertInto('stock_count_lines')
        .values(products.map((p) => ({ organization_id: auth.organizationId, stock_count_id: id, product_id: p.id, expected_at_start: p.quantity, counted: null, counted_by: null, counted_at: null, reason: null })))
        .execute();
      await this.record(trx, id, 'started', { items: products.length });
    });
    return this.get(auth, id);
  }

  /** Counts from one or several counters; counting a line again replaces it. Items outside the scope are added. */
  async recordCounts(auth: AuthContext, id: string, dto: RecordCountsDto): Promise<StockCountDto> {
    await this.tenantDb.transaction(async (trx) => {
      const count = await this.lock(trx, id);
      if (count.status !== 'counting') throw new ConflictException(`This count is ${count.status.replace(/_/g, ' ')}`);
      for (const l of dto.lines) {
        let factor = 1;
        if (l.unitId) {
          const unit = await trx.selectFrom('product_units').select(['factor', 'product_id']).where('id', '=', l.unitId).executeTakeFirst();
          if (unit?.product_id !== l.productId) throw new BadRequestException("That pack size doesn't belong to the item");
          factor = unit.factor;
        }
        const countedAt = l.countedAt ? new Date(l.countedAt) : new Date();
        if (countedAt < count.started_at) throw new BadRequestException('A line can only be counted after the count started');
        const values = { counted: l.counted * factor, counted_by: auth.userId, counted_at: countedAt, reason: l.reason?.trim() || null };
        const updated = await trx.updateTable('stock_count_lines').set(values).where('stock_count_id', '=', id).where('product_id', '=', l.productId).executeTakeFirst();
        if (Number(updated.numUpdatedRows) === 0) {
          const product = await trx.selectFrom('products').select(['tracks_stock']).where('id', '=', l.productId).executeTakeFirst();
          if (!product?.tracks_stock) throw new BadRequestException('That item does not track stock');
          await trx
            .insertInto('stock_count_lines')
            .values({ organization_id: auth.organizationId, stock_count_id: id, product_id: l.productId, expected_at_start: await this.quantityNow(trx, count.location_id, l.productId), ...values })
            .execute();
        }
      }
    });
    return this.get(auth, id);
  }

  /** Every variance needs a reason; then posted at once, or queued for approval. */
  async submit(auth: AuthContext, id: string, pin?: { userId: string; pin: string }): Promise<StockCountDto> {
    const review = await this.get(auth, id, true);
    if (review.status !== 'counting') throw new ConflictException(`This count is ${review.status.replace(/_/g, ' ')}`);
    if (review.linesCounted === 0) throw new BadRequestException('Nothing has been counted yet');
    const unexplained = review.lines.filter((l) => l.variance !== null && l.variance !== 0 && !l.reason);
    if (unexplained.length) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'VARIANCE_NEEDS_REASON',
        message: `Give a reason for every difference: ${unexplained.slice(0, 5).map((l) => l.productName).join(', ')}${unexplained.length > 5 ? '…' : ''}`,
        productIds: unexplained.map((l) => l.productId),
      });
    }
    const decision = await this.approval.atSubmit(auth, 'adjust_stock', pin);
    await this.tenantDb.transaction(async (trx) => {
      const count = await this.lock(trx, id);
      if (count.status !== 'counting') throw new ConflictException(`This count is ${count.status.replace(/_/g, ' ')}`);
      await trx.updateTable('stock_counts').set({ status: 'pending_approval', submitted_at: new Date() }).where('id', '=', id).execute();
      if (decision.post) await this.post(trx, auth, id, decision.approvedBy);
      else {
        await this.record(trx, id, 'submitted');
        await this.events.record(trx, {
          type: EventTypes.ApprovalRequested,
          aggregateType: 'stock_count',
          aggregateId: id,
          locationId: count.location_id,
          payload: { kind: 'stock_count', title: `Stock count #${count.number}`, valueMinor: review.varianceValueMinor },
        });
      }
    });
    return this.get(auth, id);
  }

  async decide(auth: AuthContext, id: string, approve: boolean, note?: string): Promise<StockCountDto> {
    await this.tenantDb.transaction(async (trx) => {
      const count = await this.lock(trx, id);
      if (count.status !== 'pending_approval') throw new ConflictException('This count is not waiting for approval');
      this.approval.assertCanDecide(auth, 'adjust_stock', count.started_by);
      if (approve) await this.post(trx, auth, id, auth.userId);
      else {
        if (!note?.trim()) throw new BadRequestException('Say why it was rejected');
        // Back to counting, so it can be corrected and resubmitted.
        await trx.updateTable('stock_counts').set({ status: 'counting', decided_by: auth.userId, decided_at: new Date(), decision_note: note.trim() }).where('id', '=', id).execute();
        await this.record(trx, id, 'rejected', { note: note.trim() });
      }
    });
    return this.get(auth, id);
  }

  async cancel(auth: AuthContext, id: string): Promise<StockCountDto> {
    await this.tenantDb.transaction(async (trx) => {
      const count = await this.lock(trx, id);
      if (count.status === 'posted' || count.status === 'cancelled') throw new ConflictException(`This count is already ${count.status}`);
      await trx.updateTable('stock_counts').set({ status: 'cancelled' }).where('id', '=', id).execute();
      await this.record(trx, id, 'cancelled');
    });
    return this.get(auth, id);
  }

  async list(auth: AuthContext, q: CountQueryDto): Promise<StockCountDto[]> {
    const ids = await this.tenantDb.transaction((trx) =>
      trx
        .selectFrom('stock_counts')
        .select('id')
        .$if(!!q.status, (qb) => qb.where('status', '=', q.status as 'counting'))
        .$if(!!q.locationId, (qb) => qb.where('location_id', '=', q.locationId!))
        .orderBy('started_at', 'desc')
        .limit(100)
        .execute(),
    );
    return Promise.all(ids.map((r) => this.get(auth, r.id)));
  }

  /**
   * The count with each line's expected quantity at the moment it was counted. Blind counts hide
   * expected numbers from counters while counting (anyone with stock history may see them).
   */
  async get(auth: AuthContext, id: string, forceReveal = false): Promise<StockCountDto> {
    return this.tenantDb.transaction(async (trx) => {
      const c = await trx
        .selectFrom('stock_counts as c')
        .innerJoin('locations as l', 'l.id', 'c.location_id')
        .selectAll('c')
        .select('l.name as location_name')
        .where('c.id', '=', id)
        .executeTakeFirst();
      if (!c) throw new NotFoundException('Stock count not found');
      const lines = await trx
        .selectFrom('stock_count_lines as cl')
        .innerJoin('products as p', 'p.id', 'cl.product_id')
        .leftJoin('stock_levels as s', (join) => join.onRef('s.product_id', '=', 'cl.product_id').on('s.location_id', '=', c.location_id))
        .select(['cl.product_id', 'p.name', 'p.unit', 'p.average_cost', 'cl.counted', 'cl.counted_at', 'cl.reason', 'cl.expected_at_start', sql<number>`coalesce(s.quantity, 0)::int`.as('now')])
        .where('cl.stock_count_id', '=', id)
        .orderBy('p.name')
        .execute();
      const reveal = forceReveal || !c.blind || c.status !== 'counting' || auth.permissions.has('stock.view_history');
      const seeCost = auth.permissions.has('costs.view');
      let netValue = 0;
      const out = [];
      for (const l of lines) {
        let expected: number | null = null;
        let variance: number | null = null;
        if (l.counted !== null && l.counted_at !== null) {
          const since = c.status === 'posted' ? 0 : await this.movementsSince(trx, c.location_id, l.product_id, l.counted_at);
          expected = c.status === 'posted' ? l.expected_at_start : expectedWhenCounted(l.now, since);
          variance = c.status === 'posted' ? l.counted - l.expected_at_start : countCorrection(l.counted, l.now, since);
        }
        const value = variance === null ? null : Math.round(variance * Number(l.average_cost));
        if (value !== null) netValue += value;
        out.push({
          productId: l.product_id,
          productName: l.name,
          unit: l.unit,
          counted: l.counted,
          countedAt: l.counted_at,
          expected: reveal ? expected : null,
          variance: reveal ? variance : null,
          varianceValueMinor: reveal && seeCost ? value : null,
          reason: l.reason,
        });
      }
      return {
        id: c.id,
        number: c.number,
        locationId: c.location_id,
        locationName: c.location_name,
        scope: c.scope,
        categories: c.categories,
        blind: c.blind,
        status: c.status,
        note: c.note,
        startedBy: c.started_by,
        startedAt: c.started_at,
        submittedAt: c.submitted_at,
        decidedBy: c.decided_by,
        decisionNote: c.decision_note,
        linesTotal: lines.length,
        linesCounted: lines.filter((l) => l.counted !== null).length,
        varianceValueMinor: reveal && seeCost ? netValue : null,
        lines: out,
      };
    });
  }

  /** Posts each counted line's correction, computed now, so sales up to this moment are accounted for. */
  private async post(trx: Trx, auth: AuthContext, id: string, approvedBy: string | null): Promise<void> {
    const c = await trx.selectFrom('stock_counts').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
    const lines = await trx.selectFrom('stock_count_lines').selectAll().where('stock_count_id', '=', id).where('counted', 'is not', null).execute();
    const entries = [];
    for (const l of lines) {
      const now = await this.quantityNow(trx, c.location_id, l.product_id);
      const since = await this.movementsSince(trx, c.location_id, l.product_id, l.counted_at!);
      const delta = countCorrection(l.counted!, now, since);
      // Keep what the system expected at counting time on the line, for the record.
      await trx.updateTable('stock_count_lines').set({ expected_at_start: expectedWhenCounted(now, since) }).where('stock_count_id', '=', id).where('product_id', '=', l.product_id).execute();
      if (delta !== 0) {
        entries.push({
          productId: l.product_id,
          locationId: c.location_id,
          type: 'stock_count' as const,
          quantityDelta: delta,
          reason: l.reason ?? `Stock count #${c.number}`,
          referenceType: 'stock_count',
          referenceId: id,
        });
      }
    }
    const results = entries.length ? await this.ledger.record(trx, entries, { organizationId: auth.organizationId, actorId: auth.userId, batchId: id }) : [];
    await trx.updateTable('stock_counts').set({ status: 'posted', decided_by: approvedBy, decided_at: new Date() }).where('id', '=', id).execute();
    await this.record(trx, id, 'posted', {
      approvedBy,
      corrections: entries.length,
      varianceValueMinor: results.reduce((s, r) => s + (r.quantityDelta > 0 ? r.costMinor : -r.costMinor), 0),
    });
  }

  private async quantityNow(trx: Trx, locationId: string, productId: string): Promise<number> {
    const row = await trx.selectFrom('stock_levels').select('quantity').where('location_id', '=', locationId).where('product_id', '=', productId).executeTakeFirst();
    return row?.quantity ?? 0;
  }

  private async movementsSince(trx: Trx, locationId: string, productId: string, since: Date): Promise<number> {
    const row = await trx
      .selectFrom('stock_movements')
      .select(sql<number>`coalesce(sum(quantity_delta), 0)::int`.as('n'))
      .where('location_id', '=', locationId)
      .where('product_id', '=', productId)
      .where('condition', '=', 'available')
      .where('created_at', '>', since)
      .executeTakeFirstOrThrow();
    return Number(row.n);
  }

  private async lock(trx: Trx, id: string) {
    const c = await trx.selectFrom('stock_counts').selectAll().where('id', '=', id).forUpdate().executeTakeFirst();
    if (!c) throw new NotFoundException('Stock count not found');
    return c;
  }

  private async record(trx: Trx, id: string, change: string, extra: Record<string, unknown> = {}): Promise<void> {
    const c = await trx.selectFrom('stock_counts').select(['number', 'location_id']).where('id', '=', id).executeTakeFirstOrThrow();
    await this.events.record(trx, { type: EventTypes.StockCountChanged, aggregateType: 'stock_count', aggregateId: id, locationId: c.location_id, payload: { change, number: c.number, ...extra } });
  }
}
