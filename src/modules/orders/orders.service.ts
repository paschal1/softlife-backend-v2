import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import type { AuthContext } from '../../auth/auth.types';
import { nextDocumentNumber } from '../../common/db/document-numbers';
import { uuidv7 } from '../../common/ids/uuidv7';
import { likeEscape } from '../../common/pagination';
import type { DB } from '../../database/database.types';
import { TenantDatabase } from '../../database/tenant-database.service';
import { EventPublisher } from '../../events/event-publisher.service';
import { EventTypes } from '../../events/event-types';
import { localParts } from '../../jobs/local-time';
import { StorageService } from '../../storage/storage.service';
import { computeTaxes } from '../settings/taxes';
import { activeTaxDefs } from '../settings/taxes.service';
import type {
  CancelOrderDto, ConfirmOrderDto, CreateOrderDto, DeliverOrderDto, OrderDto, OrderLineInputDto, OrderPaymentDto,
  OrderQueryDto, OrderSettingsDto, OrderSummaryDto, UpdateOrderDto, UpdateOrderSettingsDto,
} from './dto/orders.dto';
import { breakdownError, canMove, depositRequired, isLate, jobProfit, lineError, lineTotal, paymentStatus, type OrderStatus } from './order-rules';

type Trx = Transaction<DB>;

@Injectable()
export class OrdersService {
  constructor(
    private readonly tenantDb: TenantDatabase,
    private readonly events: EventPublisher,
    private readonly storage: StorageService,
  ) {}

  // ─── Settings ──────────────────────────────────────────────────────────────────

  async settings(): Promise<OrderSettingsDto> {
    const o = await this.tenantDb.transaction((trx) => trx.selectFrom('organizations').select(['order_deposit_percent', 'production_stages']).executeTakeFirstOrThrow());
    return { depositPercent: o.order_deposit_percent, stages: o.production_stages };
  }

  async updateSettings(auth: AuthContext, dto: UpdateOrderSettingsDto): Promise<OrderSettingsDto> {
    await this.tenantDb.transaction(async (trx) => {
      const before = await trx.selectFrom('organizations').select(['order_deposit_percent', 'production_stages']).executeTakeFirstOrThrow();
      const stages = dto.stages?.map((s) => s.trim()).filter(Boolean);
      if (stages && new Set(stages.map((s) => s.toLowerCase())).size !== stages.length) throw new BadRequestException('Each stage name must be different');
      await trx
        .updateTable('organizations')
        .set({ ...(dto.depositPercent !== undefined ? { order_deposit_percent: dto.depositPercent } : {}), ...(stages ? { production_stages: stages } : {}) })
        .execute();
      await this.events.record(trx, {
        type: EventTypes.OrganizationSettingsUpdated,
        aggregateType: 'organization',
        aggregateId: auth.organizationId,
        payload: { section: 'custom_orders', before: { depositPercent: before.order_deposit_percent, stages: before.production_stages }, after: { depositPercent: dto.depositPercent ?? before.order_deposit_percent, stages: stages ?? before.production_stages } },
      });
    });
    return this.settings();
  }

  // ─── Quotes and orders ─────────────────────────────────────────────────────────

  async create(auth: AuthContext, dto: CreateOrderDto): Promise<OrderDto> {
    const id = dto.id ?? uuidv7();
    await this.tenantDb.transaction(async (trx) => {
      if (await trx.selectFrom('custom_orders').select('id').where('id', '=', id).executeTakeFirst()) return;
      const customer = await trx.selectFrom('customers').select(['id', 'name', 'is_active']).where('id', '=', dto.customerId).executeTakeFirst();
      if (!customer?.is_active) throw new BadRequestException('Choose an active customer');
      const locationId = dto.locationId ?? auth.locationId;
      if (!locationId) throw new BadRequestException('Choose the branch doing the work');
      this.checkDelivery(dto.deliveryMethod, dto.deliveryAddress);
      const totals = await this.price(trx, dto.lines);

      await trx
        .insertInto('custom_orders')
        .values({
          id, organization_id: auth.organizationId, number: await nextDocumentNumber(trx, auth.organizationId, 'custom_order'),
          customer_id: dto.customerId, location_id: locationId, status: 'quote',
          title: dto.title?.trim() || null, note: dto.note?.trim() || null, due_date: dto.dueDate ?? null, valid_until: dto.validUntil ?? null,
          delivery_method: dto.deliveryMethod ?? 'pickup', delivery_address: dto.deliveryAddress?.trim() || null,
          subtotal_kobo: totals.subtotal, discount_kobo: totals.discount, tax_kobo: totals.taxAdded, tax_included_kobo: totals.taxIncluded, total_kobo: totals.total,
          deposit_required_kobo: depositRequired(totals.total, await this.depositPercent(trx)),
          created_by: auth.userId, confirmed_at: null, ready_at: null, delivered_at: null, delivered_by: null, delivery_note: null, cancelled_at: null, cancel_reason: null,
        })
        .execute();
      await this.writeLines(trx, auth.organizationId, id, dto.lines);
      await this.record(trx, id, 'quoted', { customerName: customer.name });
    });
    return this.get(auth, id);
  }

  /** Quotes only: once accepted, what was agreed stays fixed. */
  async update(auth: AuthContext, id: string, dto: UpdateOrderDto): Promise<OrderDto> {
    await this.tenantDb.transaction(async (trx) => {
      const o = await this.lock(trx, id);
      if (o.status !== 'quote') throw new ConflictException('Only quotes can be changed. Cancel this order and start a new quote if the work has changed.');
      const method = dto.deliveryMethod ?? o.delivery_method;
      const address = dto.deliveryAddress === undefined ? o.delivery_address : dto.deliveryAddress;
      this.checkDelivery(method, address ?? undefined);
      const set: Record<string, unknown> = {
        ...(dto.title !== undefined ? { title: dto.title?.trim() || null } : {}),
        ...(dto.note !== undefined ? { note: dto.note?.trim() || null } : {}),
        ...(dto.dueDate !== undefined ? { due_date: dto.dueDate } : {}),
        ...(dto.validUntil !== undefined ? { valid_until: dto.validUntil } : {}),
        ...(dto.deliveryMethod !== undefined ? { delivery_method: dto.deliveryMethod } : {}),
        ...(dto.deliveryAddress !== undefined ? { delivery_address: dto.deliveryAddress?.trim() || null } : {}),
      };
      if (dto.lines) {
        const totals = await this.price(trx, dto.lines);
        await trx.deleteFrom('custom_order_lines').where('order_id', '=', id).execute();
        await this.writeLines(trx, o.organization_id, id, dto.lines);
        Object.assign(set, {
          subtotal_kobo: totals.subtotal, discount_kobo: totals.discount, tax_kobo: totals.taxAdded, tax_included_kobo: totals.taxIncluded, total_kobo: totals.total,
          deposit_required_kobo: depositRequired(totals.total, await this.depositPercent(trx)),
        });
      }
      if (Object.keys(set).length) await trx.updateTable('custom_orders').set(set).where('id', '=', id).execute();
      await this.record(trx, id, 'quote_edited');
    });
    return this.get(auth, id);
  }

  /** The customer said yes: needs the deposit (unless waived), then the production stages are created. */
  async confirm(auth: AuthContext, id: string, dto: ConfirmOrderDto): Promise<OrderDto> {
    await this.tenantDb.transaction(async (trx) => {
      const o = await this.lock(trx, id);
      if (!canMove(o.status, 'confirmed')) throw new ConflictException(`This order is ${o.status.replace(/_/g, ' ')}`);
      const today = await this.today(trx);
      if (o.valid_until && o.valid_until < today) throw new ConflictException(`This quote expired on ${o.valid_until}. Extend its validity first.`);
      if (o.paid_kobo < o.deposit_required_kobo) {
        if (!dto.waiveDeposit) {
          throw new ConflictException({ statusCode: 409, error: 'DEPOSIT_REQUIRED', message: `The deposit of ${o.deposit_required_kobo} (minor units) hasn't been paid yet. Take payment first, or start without it.`, depositRequiredMinor: o.deposit_required_kobo, paidMinor: o.paid_kobo });
        }
        if (!auth.permissions.has('orders.waive')) throw new ForbiddenException("Your role can't start an order without its deposit");
      }
      this.checkDelivery(o.delivery_method, o.delivery_address ?? undefined, true);
      const { production_stages } = await trx.selectFrom('organizations').select('production_stages').executeTakeFirstOrThrow();
      await trx
        .insertInto('custom_order_stages')
        .values(production_stages.map((name, i) => ({ id: uuidv7(), organization_id: o.organization_id, order_id: id, position: i + 1, name, assigned_to: null, due_date: null, note: null, started_at: null, completed_at: null })))
        .execute();
      await trx.updateTable('custom_orders').set({ status: 'confirmed', confirmed_at: new Date() }).where('id', '=', id).execute();
      await this.record(trx, id, 'confirmed', { depositWaived: o.paid_kobo < o.deposit_required_kobo });
    });
    return this.get(auth, id);
  }

  async pay(auth: AuthContext, id: string, dto: OrderPaymentDto): Promise<OrderDto> {
    await this.tenantDb.transaction(async (trx) => {
      const payId = dto.id ?? uuidv7();
      if (await trx.selectFrom('custom_order_payments').select('id').where('id', '=', payId).executeTakeFirst()) return;
      const o = await this.lock(trx, id);
      if (o.status === 'cancelled') throw new ConflictException('This order was cancelled');
      const balance = o.total_kobo - o.paid_kobo;
      if (dto.amountMinor > balance) throw new BadRequestException(`That is more than the balance owing (${balance} in minor units)`);
      await this.insertPayment(trx, auth, id, { id: payId, type: 'payment', amountMinor: dto.amountMinor, method: dto.method, reference: dto.reference, note: dto.note, occurredAt: dto.occurredAt });
      await this.record(trx, id, 'payment', { amountMinor: dto.amountMinor, method: dto.method, balanceAfterMinor: balance - dto.amountMinor });
    });
    return this.get(auth, id);
  }

  /** Handover: collected, or delivered. The balance must be cleared unless someone allowed to waive it says otherwise. */
  async deliver(auth: AuthContext, id: string, dto: DeliverOrderDto): Promise<OrderDto> {
    await this.tenantDb.transaction(async (trx) => {
      const o = await this.lock(trx, id);
      if (!canMove(o.status, 'delivered') || o.status !== 'ready') throw new ConflictException(o.status === 'delivered' ? 'Already handed over' : `This order isn't ready yet (it is ${o.status.replace(/_/g, ' ')})`);
      const balance = o.total_kobo - o.paid_kobo;
      if (balance > 0) {
        if (!dto.waiveBalance) {
          throw new ConflictException({ statusCode: 409, error: 'BALANCE_OWING', message: 'The customer still owes a balance. Take payment, or hand over anyway.', balanceMinor: balance });
        }
        if (!auth.permissions.has('orders.waive')) throw new ForbiddenException("Your role can't hand over an order with a balance owing");
      }
      await trx.updateTable('custom_orders').set({ status: 'delivered', delivered_at: new Date(), delivered_by: auth.userId, delivery_note: dto.note?.trim() || null }).where('id', '=', id).execute();
      await this.record(trx, id, 'delivered', { balanceLeftMinor: balance, note: dto.note ?? null });
    });
    return this.get(auth, id);
  }

  /** Cancelling gives back what was paid: the refund method is required whenever money was taken. */
  async cancel(auth: AuthContext, id: string, dto: CancelOrderDto): Promise<OrderDto> {
    await this.tenantDb.transaction(async (trx) => {
      const o = await this.lock(trx, id);
      if (!canMove(o.status, 'cancelled')) throw new ConflictException(`This order is already ${o.status}`);
      if (o.paid_kobo > 0) {
        if (!dto.refundMethod) throw new BadRequestException(`${o.paid_kobo} (minor units) was paid on this order: say how it is being refunded`);
        await this.insertPayment(trx, auth, id, { id: uuidv7(), type: 'refund', amountMinor: o.paid_kobo, method: dto.refundMethod, note: `Cancelled: ${dto.reason.trim()}` });
      }
      await trx.updateTable('custom_orders').set({ status: 'cancelled', cancelled_at: new Date(), cancel_reason: dto.reason.trim() }).where('id', '=', id).execute();
      await this.record(trx, id, 'cancelled', { reason: dto.reason.trim(), refundedMinor: o.paid_kobo });
    });
    return this.get(auth, id);
  }

  // ─── Reading ───────────────────────────────────────────────────────────────────

  async list(q: OrderQueryDto): Promise<OrderSummaryDto[]> {
    return this.tenantDb.transaction(async (trx) => {
      const today = await this.today(trx);
      const pattern = q.search?.trim() ? `%${likeEscape(q.search.trim())}%` : null;
      const rows = await trx
        .selectFrom('custom_orders as o')
        .innerJoin('customers as c', 'c.id', 'o.customer_id')
        .selectAll('o')
        .select('c.name as customer_name')
        .$if(!!q.status, (qb) => qb.where('o.status', '=', q.status!))
        .$if(!!q.customerId, (qb) => qb.where('o.customer_id', '=', q.customerId!))
        .$if(q.owing === 'true', (qb) => qb.where(sql<boolean>`o.paid_kobo < o.total_kobo`).where('o.status', '<>', 'cancelled'))
        .$if(q.late === 'true', (qb) => qb.where('o.due_date', '<', today).where('o.status', 'in', ['confirmed', 'in_production']))
        .$if(pattern !== null, (qb) => qb.where((eb) => eb.or([eb('o.title', 'ilike', pattern!), eb(sql<string>`o.number::text`, 'like', pattern!), eb('c.name', 'ilike', pattern!)])))
        .orderBy(sql`case when o.status in ('confirmed','in_production') then 0 else 1 end`)
        .orderBy(sql`o.due_date asc nulls last`)
        .orderBy('o.created_at', 'desc')
        .limit(200)
        .execute();
      return rows.map((r) => summary(r, r.customer_name, today));
    });
  }

  async get(auth: AuthContext, id: string): Promise<OrderDto> {
    const base = await this.tenantDb.transaction(async (trx) => {
      const today = await this.today(trx);
      const o = await trx
        .selectFrom('custom_orders as o')
        .innerJoin('customers as c', 'c.id', 'o.customer_id')
        .selectAll('o')
        .select('c.name as customer_name')
        .where('o.id', '=', id)
        .executeTakeFirst();
      if (!o) throw new NotFoundException('Order not found');
      const [lines, payments, stages, files, materials] = await Promise.all([
        trx.selectFrom('custom_order_lines').selectAll().where('order_id', '=', id).orderBy('line_no').execute(),
        trx.selectFrom('custom_order_payments').selectAll().where('order_id', '=', id).orderBy('occurred_at').execute(),
        trx.selectFrom('custom_order_stages as s').leftJoin('users as u', 'u.id', 's.assigned_to').selectAll('s').select('u.full_name as assignee').where('s.order_id', '=', id).orderBy('s.position').execute(),
        trx.selectFrom('custom_order_files').selectAll().where('order_id', '=', id).orderBy('created_at').execute(),
        trx.selectFrom('custom_order_materials as m').innerJoin('products as p', 'p.id', 'm.product_id').selectAll('m').select(['p.name as product_name', 'p.unit']).where('m.order_id', '=', id).orderBy('m.created_at').execute(),
      ]);
      return { o, today, lines, payments, stages, files, materials };
    });
    const { o, today, lines, payments, stages, files, materials } = base;
    const seeCost = auth.permissions.has('costs.view');
    const materialsCost = materials.reduce((s, m) => s + m.cost_kobo, 0);
    return {
      ...summary(o, o.customer_name, today),
      locationId: o.location_id,
      note: o.note,
      validUntil: o.valid_until,
      deliveryMethod: o.delivery_method,
      deliveryAddress: o.delivery_address,
      subtotalMinor: o.subtotal_kobo,
      discountMinor: o.discount_kobo,
      taxMinor: o.tax_kobo,
      taxIncludedMinor: o.tax_included_kobo,
      materialsCostMinor: seeCost ? materialsCost : null,
      profitMinor: seeCost ? jobProfit(o.subtotal_kobo, o.discount_kobo, o.tax_included_kobo, materialsCost) : null,
      confirmedAt: o.confirmed_at,
      readyAt: o.ready_at,
      deliveredAt: o.delivered_at,
      deliveryNote: o.delivery_note,
      cancelReason: o.cancel_reason,
      lines: lines.map((l) => ({ id: l.id, lineNo: l.line_no, productId: l.product_id, description: l.description, quantity: l.quantity, unitPriceMinor: l.unit_price_kobo, discountMinor: l.discount_kobo, lineTotalMinor: l.line_total_kobo, breakdown: (l.breakdown as unknown as { label: string; quantity: number }[]) ?? [], customisation: l.customisation })),
      payments: payments.map((p) => ({ id: p.id, type: p.type, amountMinor: p.amount_kobo, method: p.method, reference: p.reference, note: p.note, occurredAt: p.occurred_at })),
      stages: stages.map((s) => ({ id: s.id, position: s.position, name: s.name, status: s.status, assignedTo: s.assigned_to, assignedToName: s.assignee, dueDate: s.due_date, note: s.note, startedAt: s.started_at, completedAt: s.completed_at })),
      files: await Promise.all(files.map(async (f) => ({ id: f.id, kind: f.kind, filename: f.filename, contentType: f.content_type, sizeBytes: f.size_bytes, downloadUrl: (await this.storage.downloadUrl(f.storage_key, f.filename)).url, approvedAt: f.approved_at, approvalNote: f.approval_note, createdAt: f.created_at }))),
      materials: materials.map((m) => ({ id: m.id, productId: m.product_id, productName: m.product_name, quantity: m.quantity, unit: m.unit, costMinor: seeCost ? m.cost_kobo : null, createdAt: m.created_at })),
    };
  }

  // ─── Shared with production ────────────────────────────────────────────────────

  async lock(trx: Trx, id: string) {
    const o = await trx.selectFrom('custom_orders').selectAll().where('id', '=', id).forUpdate().executeTakeFirst();
    if (!o) throw new NotFoundException('Order not found');
    return o;
  }

  async record(trx: Trx, id: string, change: string, extra: Record<string, unknown> = {}): Promise<void> {
    const o = await trx.selectFrom('custom_orders as o').innerJoin('customers as c', 'c.id', 'o.customer_id').select(['o.number', 'o.location_id', 'o.total_kobo', 'o.title', 'c.name']).where('o.id', '=', id).executeTakeFirstOrThrow();
    await this.events.record(trx, {
      type: EventTypes.CustomOrderChanged,
      aggregateType: 'custom_order',
      aggregateId: id,
      locationId: o.location_id,
      payload: { change, number: o.number, customerName: o.name, title: o.title, totalMinor: o.total_kobo, ...extra },
    });
  }

  // ─── Internals ─────────────────────────────────────────────────────────────────

  private async insertPayment(trx: Trx, auth: AuthContext, orderId: string, p: { id: string; type: 'payment' | 'refund'; amountMinor: number; method: 'cash' | 'transfer' | 'card' | 'mobile_money'; reference?: string; note?: string; occurredAt?: string }): Promise<void> {
    await trx
      .insertInto('custom_order_payments')
      .values({ id: p.id, organization_id: auth.organizationId, order_id: orderId, type: p.type, amount_kobo: p.amountMinor, method: p.method, reference: p.reference?.trim() || null, note: p.note?.trim() || null, created_by: auth.userId, ...(p.occurredAt ? { occurred_at: new Date(p.occurredAt) } : {}) })
      .execute();
  }

  /** Line totals, then tax on each line after its discount (same rules as sales). */
  private async price(trx: Trx, lines: OrderLineInputDto[]) {
    const productIds = [...new Set(lines.map((l) => l.productId).filter((p): p is string => !!p))];
    const products = productIds.length ? await trx.selectFrom('products').select(['id', 'category', 'is_active']).where('id', 'in', productIds).execute() : [];
    lines.forEach((l, i) => {
      const problem = lineError(l) ?? breakdownError(l.quantity, l.breakdown);
      if (problem) throw new BadRequestException(`Line ${i + 1}: ${problem}`);
      if (l.productId && !products.some((p) => p.id === l.productId && p.is_active)) throw new BadRequestException(`Line ${i + 1}: unknown or inactive item`);
    });
    const taxes = computeTaxes(
      lines.map((l, i) => ({ productId: l.productId ?? `line-${i}`, category: products.find((p) => p.id === l.productId)?.category ?? null, quantity: l.quantity, netMinor: lineTotal(l) })),
      await activeTaxDefs(trx),
    );
    const subtotal = lines.reduce((s, l) => s + l.quantity * l.unitPriceMinor, 0);
    const discount = lines.reduce((s, l) => s + (l.discountMinor ?? 0), 0);
    return { subtotal, discount, taxAdded: taxes.addedMinor, taxIncluded: taxes.includedMinor, total: subtotal - discount + taxes.addedMinor };
  }

  private async writeLines(trx: Trx, organizationId: string, orderId: string, lines: OrderLineInputDto[]): Promise<void> {
    await trx
      .insertInto('custom_order_lines')
      .values(lines.map((l, i) => ({
        id: uuidv7(), organization_id: organizationId, order_id: orderId, line_no: i + 1, product_id: l.productId ?? null, description: l.description.trim(),
        quantity: l.quantity, unit_price_kobo: l.unitPriceMinor, discount_kobo: l.discountMinor ?? 0, line_total_kobo: lineTotal(l),
        breakdown: JSON.stringify((l.breakdown ?? []).map((b) => ({ label: b.label.trim(), quantity: b.quantity }))), customisation: l.customisation?.trim() || null,
      })))
      .execute();
  }

  private checkDelivery(method: string | undefined, address: string | undefined, confirming = false): void {
    if (method === 'delivery' && confirming && !address?.trim()) throw new BadRequestException('Add the delivery address before confirming a delivery order');
  }

  private async depositPercent(trx: Trx): Promise<number> {
    return (await trx.selectFrom('organizations').select('order_deposit_percent').executeTakeFirstOrThrow()).order_deposit_percent;
  }

  private async today(trx: Trx): Promise<string> {
    const { timezone } = await trx.selectFrom('organizations').select('timezone').executeTakeFirstOrThrow();
    return localParts(new Date(), timezone).date;
  }
}

function summary(
  o: { id: string; number: number; customer_id: string; title: string | null; status: string; due_date: string | null; total_kobo: number; paid_kobo: number; deposit_required_kobo: number; created_at: Date },
  customerName: string,
  today: string,
): OrderSummaryDto {
  return {
    id: o.id,
    number: o.number,
    customerId: o.customer_id,
    customerName,
    title: o.title,
    status: o.status,
    dueDate: o.due_date,
    isLate: isLate(o.due_date, o.status as OrderStatus, today),
    totalMinor: o.total_kobo,
    paidMinor: o.paid_kobo,
    balanceMinor: o.status === 'cancelled' ? 0 : o.total_kobo - o.paid_kobo,
    paymentStatus: paymentStatus(o.total_kobo, o.paid_kobo, o.deposit_required_kobo),
    depositRequiredMinor: o.deposit_required_kobo,
    createdAt: o.created_at,
  };
}
