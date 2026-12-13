import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import type { Transaction } from 'kysely';
import type { AuthContext } from '../../auth/auth.types';
import { nextDocumentNumber } from '../../common/db/document-numbers';
import { uuidv7 } from '../../common/ids/uuidv7';
import type { DB } from '../../database/database.types';
import { TenantDatabase } from '../../database/tenant-database.service';
import { EventPublisher } from '../../events/event-publisher.service';
import { EventTypes } from '../../events/event-types';
import { DocumentApproval } from '../approvals/document-approval.service';
import { StockLedger, type LedgerEntry } from '../inventory/stock-ledger.service';
import type { CreateTransferDto, ReceiveTransferDto, TransferDto, TransferQueryDto } from './dto/stock-control.dto';

type Trx = Transaction<DB>;

/**
 * Transfers in transit: the sending branch sends (stock leaves it, batch by batch), the
 * receiving branch confirms what arrived. A shortfall is recorded with a reason and its value,
 * and the owner is told; it never vanishes silently.
 */
@Injectable()
export class TransfersService {
  constructor(
    private readonly tenantDb: TenantDatabase,
    private readonly events: EventPublisher,
    private readonly approval: DocumentApproval,
    private readonly ledger: StockLedger,
  ) {}

  async create(auth: AuthContext, dto: CreateTransferDto): Promise<TransferDto> {
    if (dto.fromLocationId === dto.toLocationId) throw new BadRequestException('Choose two different branches');
    const id = dto.id ?? uuidv7();
    const exists = await this.tenantDb.transaction((trx) => trx.selectFrom('stock_transfers').select('id').where('id', '=', id).executeTakeFirst());
    if (exists) return this.get(auth, id);
    const decision = await this.approval.atSubmit(auth, 'transfer_stock', dto.managerApproval);

    await this.tenantDb.transaction(async (trx) => {
      await trx
        .insertInto('stock_transfers')
        .values({
          id,
          organization_id: auth.organizationId,
          number: await nextDocumentNumber(trx, auth.organizationId, 'transfer'),
          from_location_id: dto.fromLocationId,
          to_location_id: dto.toLocationId,
          status: 'pending_approval',
          note: dto.note?.trim() || null,
          created_by: auth.userId,
          decided_by: null,
          decided_at: null,
          decision_note: null,
          sent_at: null,
          received_by: null,
          received_at: null,
        })
        .execute();
      const lines = [];
      for (const i of dto.items) {
        let factor = 1;
        if (i.unitId) {
          const unit = await trx.selectFrom('product_units').select(['factor', 'product_id']).where('id', '=', i.unitId).executeTakeFirst();
          if (unit?.product_id !== i.productId) throw new BadRequestException("That pack size doesn't belong to the item");
          factor = unit.factor;
        }
        lines.push({
          id: uuidv7(),
          organization_id: auth.organizationId,
          stock_transfer_id: id,
          product_id: i.productId,
          requested_lot_id: i.batchId ?? null,
          source_lot_id: null,
          batch_number: null,
          expiry_date: null,
          unit_cost: null,
          quantity: i.quantity * factor,
          quantity_received: null,
          difference_reason: null,
        });
      }
      await trx.insertInto('stock_transfer_lines').values(lines).execute();
      if (decision.post) await this.send(trx, auth, id, decision.approvedBy);
      else {
        await this.record(trx, id, 'submitted');
        await this.events.record(trx, {
          type: EventTypes.ApprovalRequested,
          aggregateType: 'transfer',
          aggregateId: id,
          locationId: dto.fromLocationId,
          payload: { kind: 'transfer', title: 'Stock transfer between branches', valueMinor: null },
        });
      }
    });
    return this.get(auth, id);
  }

  async decide(auth: AuthContext, id: string, approve: boolean, note?: string): Promise<TransferDto> {
    await this.tenantDb.transaction(async (trx) => {
      const t = await this.lock(trx, id);
      if (t.status !== 'pending_approval') throw new ConflictException('This transfer is not waiting for approval');
      this.approval.assertCanDecide(auth, 'transfer_stock', t.created_by);
      if (approve) await this.send(trx, auth, id, auth.userId);
      else {
        if (!note?.trim()) throw new BadRequestException('Say why it was rejected');
        await trx.updateTable('stock_transfers').set({ status: 'rejected', decided_by: auth.userId, decided_at: new Date(), decision_note: note.trim() }).where('id', '=', id).execute();
        await this.record(trx, id, 'rejected', { note: note.trim() });
      }
    });
    return this.get(auth, id);
  }

  /** The receiving branch confirms what arrived; anything short needs a reason. */
  async receive(auth: AuthContext, id: string, dto: ReceiveTransferDto): Promise<TransferDto> {
    await this.tenantDb.transaction(async (trx) => {
      const t = await this.lock(trx, id);
      if (t.status !== 'in_transit') throw new ConflictException(`This transfer is ${t.status.replace(/_/g, ' ')}`);
      if (auth.locationId && auth.locationId !== t.to_location_id && !auth.permissions.has('stock.transfer')) {
        throw new ForbiddenException('Only the receiving branch can confirm this transfer');
      }
      const lines = await trx.selectFrom('stock_transfer_lines').selectAll().where('stock_transfer_id', '=', id).execute();
      const given = new Map((dto.lines ?? []).map((l) => [l.lineId, l]));
      for (const key of given.keys()) if (!lines.some((l) => l.id === key)) throw new BadRequestException('A line is not on this transfer');

      const entries: LedgerEntry[] = [];
      let differences = false;
      for (const l of lines) {
        const g = given.get(l.id);
        const received = g?.quantityReceived ?? l.quantity;
        if (received > l.quantity) throw new BadRequestException('More received than was sent: record the extra as a separate correction');
        if (received < l.quantity && !g?.reason?.trim()) throw new BadRequestException('Say why less arrived than was sent');
        if (received < l.quantity) differences = true;
        await trx
          .updateTable('stock_transfer_lines')
          .set({ quantity_received: received, difference_reason: received < l.quantity ? g!.reason!.trim() : null })
          .where('id', '=', l.id)
          .execute();
        if (received > 0) {
          entries.push({
            productId: l.product_id,
            locationId: t.to_location_id,
            type: 'transfer_in',
            quantityDelta: received,
            unitCostMinor: l.unit_cost === null ? null : Number(l.unit_cost),
            lot: { batchNumber: l.batch_number, expiryDate: l.expiry_date, originLotId: l.source_lot_id },
            referenceType: 'transfer',
            referenceId: id,
          });
        }
      }
      if (entries.length) await this.ledger.record(trx, entries, { organizationId: auth.organizationId, actorId: auth.userId, batchId: uuidv7() });
      await trx
        .updateTable('stock_transfers')
        .set({ status: 'received', has_differences: differences, received_by: auth.userId, received_at: new Date() })
        .where('id', '=', id)
        .execute();
      const missingValue = lines.reduce((s, l) => {
        const g = given.get(l.id);
        const short = l.quantity - (g?.quantityReceived ?? l.quantity);
        return s + Math.round(short * Number(l.unit_cost ?? 0));
      }, 0);
      await this.record(trx, id, differences ? 'received_short' : 'received', { missingValueMinor: missingValue });
    });
    return this.get(auth, id);
  }

  async cancel(auth: AuthContext, id: string): Promise<TransferDto> {
    await this.tenantDb.transaction(async (trx) => {
      const t = await this.lock(trx, id);
      if (t.status !== 'pending_approval') throw new ConflictException('Only transfers that haven\'t been sent can be cancelled');
      await trx.updateTable('stock_transfers').set({ status: 'cancelled' }).where('id', '=', id).execute();
      await this.record(trx, id, 'cancelled');
    });
    return this.get(auth, id);
  }

  async list(auth: AuthContext, q: TransferQueryDto): Promise<TransferDto[]> {
    const ids = await this.tenantDb.transaction((trx) =>
      trx
        .selectFrom('stock_transfers')
        .select('id')
        .$if(!!q.status, (qb) => qb.where('status', '=', q.status as 'in_transit'))
        .$if(!!q.locationId, (qb) => qb.where((eb) => eb.or([eb('from_location_id', '=', q.locationId!), eb('to_location_id', '=', q.locationId!)])))
        .orderBy('created_at', 'desc')
        .limit(200)
        .execute(),
    );
    return Promise.all(ids.map((r) => this.get(auth, r.id)));
  }

  async get(auth: AuthContext, id: string): Promise<TransferDto> {
    return this.tenantDb.transaction(async (trx) => {
      const t = await trx
        .selectFrom('stock_transfers as t')
        .innerJoin('locations as f', 'f.id', 't.from_location_id')
        .innerJoin('locations as d', 'd.id', 't.to_location_id')
        .selectAll('t')
        .select(['f.name as from_name', 'd.name as to_name'])
        .where('t.id', '=', id)
        .executeTakeFirst();
      if (!t) throw new NotFoundException('Transfer not found');
      const lines = await trx
        .selectFrom('stock_transfer_lines as l')
        .innerJoin('products as p', 'p.id', 'l.product_id')
        .selectAll('l')
        .select(['p.name', 'p.unit'])
        .where('l.stock_transfer_id', '=', id)
        .orderBy('p.name')
        .execute();
      const seeCost = auth.permissions.has('costs.view');
      return {
        id: t.id,
        number: t.number,
        fromLocationId: t.from_location_id,
        fromLocationName: t.from_name,
        toLocationId: t.to_location_id,
        toLocationName: t.to_name,
        status: t.status,
        hasDifferences: t.has_differences,
        note: t.note,
        createdBy: t.created_by,
        createdAt: t.created_at,
        sentAt: t.sent_at,
        receivedAt: t.received_at,
        hoursInTransit: t.status === 'in_transit' && t.sent_at ? Math.floor((Date.now() - t.sent_at.getTime()) / 3_600_000) : null,
        lines: lines.map((l) => ({
          id: l.id,
          productId: l.product_id,
          productName: l.name,
          unit: l.unit,
          batchNumber: l.batch_number,
          expiryDate: l.expiry_date,
          quantity: l.quantity,
          quantityReceived: l.quantity_received,
          differenceReason: l.difference_reason,
          missingValueMinor: seeCost && l.quantity_received !== null ? Math.round((l.quantity - l.quantity_received) * Number(l.unit_cost ?? 0)) : null,
        })),
      };
    });
  }

  /** Stock leaves the sending branch; the requested lines become one line per batch that left. */
  private async send(trx: Trx, auth: AuthContext, id: string, approvedBy: string | null): Promise<void> {
    const t = await trx.selectFrom('stock_transfers').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
    const requested = await trx.selectFrom('stock_transfer_lines').selectAll().where('stock_transfer_id', '=', id).execute();
    const results = await this.ledger.record(
      trx,
      requested.map((l) => ({
        productId: l.product_id,
        locationId: t.from_location_id,
        type: 'transfer_out' as const,
        quantityDelta: -l.quantity,
        lotId: l.requested_lot_id,
        reason: t.note,
        referenceType: 'transfer',
        referenceId: id,
      })),
      { organizationId: auth.organizationId, actorId: auth.userId, batchId: id },
    );
    const lotIds = results.flatMap((r) => r.lots.map((x) => x.lotId)).filter((x): x is string => !!x);
    const lots = lotIds.length ? await trx.selectFrom('stock_lots').select(['id', 'batch_number', 'expiry_date']).where('id', 'in', lotIds).execute() : [];
    await trx.deleteFrom('stock_transfer_lines').where('stock_transfer_id', '=', id).execute();
    await trx
      .insertInto('stock_transfer_lines')
      .values(
        results.flatMap((r) =>
          r.lots.map((x) => {
            const lot = lots.find((l) => l.id === x.lotId);
            return {
              id: uuidv7(),
              organization_id: auth.organizationId,
              stock_transfer_id: id,
              product_id: r.productId,
              requested_lot_id: null,
              source_lot_id: x.lotId,
              batch_number: lot?.batch_number ?? null,
              expiry_date: lot?.expiry_date ?? null,
              unit_cost: x.quantity > 0 ? x.costMinor / x.quantity : 0,
              quantity: x.quantity,
              quantity_received: null,
              difference_reason: null,
            };
          }),
        ),
      )
      .execute();
    await trx.updateTable('stock_transfers').set({ status: 'in_transit', sent_at: new Date(), decided_by: approvedBy, decided_at: new Date() }).where('id', '=', id).execute();
    await this.record(trx, id, 'sent', { approvedBy, valueMinor: results.reduce((s, r) => s + r.costMinor, 0) });
  }

  private async lock(trx: Trx, id: string) {
    const t = await trx.selectFrom('stock_transfers').selectAll().where('id', '=', id).forUpdate().executeTakeFirst();
    if (!t) throw new NotFoundException('Transfer not found');
    return t;
  }

  private async record(trx: Trx, id: string, change: string, extra: Record<string, unknown> = {}): Promise<void> {
    const t = await trx
      .selectFrom('stock_transfers as t')
      .innerJoin('locations as f', 'f.id', 't.from_location_id')
      .innerJoin('locations as d', 'd.id', 't.to_location_id')
      .select(['t.number', 't.from_location_id', 'f.name as from_name', 'd.name as to_name'])
      .where('t.id', '=', id)
      .executeTakeFirstOrThrow();
    await this.events.record(trx, {
      type: EventTypes.TransferChanged,
      aggregateType: 'transfer',
      aggregateId: id,
      locationId: t.from_location_id,
      payload: { change, number: t.number, from: t.from_name, to: t.to_name, ...extra },
    });
  }
}
