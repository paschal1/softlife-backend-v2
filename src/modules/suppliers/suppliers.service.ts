import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import type { Selectable, Transaction } from 'kysely';
import type { AuthContext } from '../../auth/auth.types';
import { PG_UNIQUE_VIOLATION, pgErrorCode } from '../../common/db/pg-errors';
import { uuidv7 } from '../../common/ids/uuidv7';
import { likeEscape } from '../../common/pagination';
import { normalizePhone } from '../../common/phone';
import type { DB } from '../../database/database.types';
import { TenantDatabase } from '../../database/tenant-database.service';
import { EventPublisher } from '../../events/event-publisher.service';
import { EventTypes } from '../../events/event-types';
import { addDays, localParts } from '../../jobs/local-time';
import { ApprovalPolicy } from '../approvals/approval-policy.service';
import { StockLedger, type LedgerEntry } from '../inventory/stock-ledger.service';
import type {
  CreateSupplierDto,
  SupplierDetailDto,
  SupplierDto,
  SupplierPaymentDto,
  SupplierQueryDto,
  SupplierReturnDto,
  SupplierReturnResultDto,
  UpdateSupplierDto,
} from './dto/suppliers.dto';
import { openBills } from './payables';

type Trx = Transaction<DB>;

/** Suppliers, what we owe them (bills raise it; payments and return credits lower it), and returns. */
@Injectable()
export class SuppliersService {
  constructor(
    private readonly tenantDb: TenantDatabase,
    private readonly events: EventPublisher,
    private readonly ledger: StockLedger,
    private readonly approvals: ApprovalPolicy,
  ) {}

  async list(q: SupplierQueryDto): Promise<SupplierDto[]> {
    return this.tenantDb.transaction(async (trx) => {
      const pattern = q.search?.trim() ? `%${likeEscape(q.search.trim())}%` : null;
      const rows = await trx
        .selectFrom('suppliers')
        .selectAll()
        .$if(q.includeInactive !== 'true', (qb) => qb.where('is_active', '=', true))
        .$if(pattern !== null, (qb) => qb.where((eb) => eb.or([eb('name', 'ilike', pattern!), eb('contact_name', 'ilike', pattern!), eb('phone', 'like', pattern!)])))
        .orderBy('name')
        .execute();
      const today = await this.today(trx);
      const balances = await this.balances(trx, rows.map((r) => r.id), today);
      const out = rows.map((r) => toDto(r, balances.get(r.id)));
      return q.owed === 'true' ? out.filter((s) => s.balanceMinor > 0).sort((a, b) => b.overdueMinor - a.overdueMinor || b.balanceMinor - a.balanceMinor) : out;
    });
  }

  async get(auth: AuthContext, id: string): Promise<SupplierDetailDto> {
    return this.tenantDb.transaction(async (trx) => {
      const s = await trx.selectFrom('suppliers').selectAll().where('id', '=', id).executeTakeFirst();
      if (!s) throw new NotFoundException('Supplier not found');
      const today = await this.today(trx);
      const txns = await trx.selectFrom('supplier_transactions').selectAll().where('supplier_id', '=', id).orderBy('occurred_at', 'desc').execute();
      const bills = txns.filter((t) => t.type === 'bill');
      const settled = txns.filter((t) => t.type !== 'bill').reduce((sum, t) => sum + t.amount_kobo, 0);
      const ledger = openBills(bills.map((b) => ({ id: b.id, amountMinor: b.amount_kobo, dueDate: b.due_date, occurredAt: b.occurred_at })), settled, today);
      const products = await trx
        .selectFrom('supplier_products as sp')
        .innerJoin('products as p', 'p.id', 'sp.product_id')
        .select(['sp.product_id', 'p.name', 'sp.supplier_code', 'sp.last_unit_cost', 'sp.last_received_at'])
        .where('sp.supplier_id', '=', id)
        .orderBy('p.name')
        .execute();
      const seeCost = auth.permissions.has('costs.view');
      return {
        ...toDto(s, ledger),
        openBills: ledger.open.map((b) => ({
          id: b.id,
          amountMinor: b.amountMinor,
          outstandingMinor: b.outstandingMinor,
          dueDate: b.dueDate,
          daysOverdue: b.daysOverdue,
          reference: bills.find((x) => x.id === b.id)?.reference ?? null,
          occurredAt: b.occurredAt,
        })),
        recentTransactions: txns.slice(0, 50).map((t) => ({
          id: t.id,
          type: t.type,
          effectMinor: t.type === 'bill' ? t.amount_kobo : -t.amount_kobo,
          method: t.method,
          reference: t.reference,
          note: t.note,
          occurredAt: t.occurred_at,
        })),
        products: products.map((p) => ({
          productId: p.product_id,
          productName: p.name,
          supplierCode: p.supplier_code,
          lastUnitCostMinor: seeCost && p.last_unit_cost !== null ? Math.round(Number(p.last_unit_cost) * 100) / 100 : null,
          lastReceivedAt: p.last_received_at,
        })),
      };
    });
  }

  async create(auth: AuthContext, dto: CreateSupplierDto): Promise<SupplierDto> {
    return this.friendly(() =>
      this.tenantDb.transaction(async (trx) => {
        const id = uuidv7();
        const phone = dto.phone ? await this.phone(trx, dto.phone) : null;
        await trx
          .insertInto('suppliers')
          .values({
            id,
            organization_id: auth.organizationId,
            name: dto.name.trim(),
            contact_name: dto.contactName?.trim() || null,
            phone,
            email: dto.email?.trim().toLowerCase() || null,
            address: dto.address?.trim() || null,
            bank_name: dto.bankName?.trim() || null,
            account_name: dto.accountName?.trim() || null,
            account_number: dto.accountNumber?.trim() || null,
            payment_terms_days: dto.paymentTermsDays ?? null,
            notes: dto.notes?.trim() || null,
          })
          .execute();
        await this.events.record(trx, { type: EventTypes.SupplierCreated, aggregateType: 'supplier', aggregateId: id, payload: { after: { name: dto.name.trim() } } });
        const row = await trx.selectFrom('suppliers').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
        return toDto(row, undefined);
      }),
    );
  }

  async update(auth: AuthContext, id: string, dto: UpdateSupplierDto): Promise<SupplierDto> {
    return this.friendly(() =>
      this.tenantDb.transaction(async (trx) => {
        const current = await trx.selectFrom('suppliers').selectAll().where('id', '=', id).forUpdate().executeTakeFirst();
        if (!current) throw new NotFoundException('Supplier not found');
        const text = (v: string | null | undefined) => (v === undefined ? undefined : v === null ? null : v.trim() || null);
        const changes: Record<string, unknown> = {
          name: dto.name?.trim(),
          contact_name: text(dto.contactName),
          phone: dto.phone === undefined ? undefined : dto.phone === null ? null : await this.phone(trx, dto.phone),
          email: dto.email === undefined ? undefined : dto.email?.trim().toLowerCase() || null,
          address: text(dto.address),
          bank_name: text(dto.bankName),
          account_name: text(dto.accountName),
          account_number: text(dto.accountNumber),
          payment_terms_days: dto.paymentTermsDays,
          notes: text(dto.notes),
          is_active: dto.isActive,
        };
        const set = Object.fromEntries(Object.entries(changes).filter(([k, v]) => v !== undefined && v !== (current as Record<string, unknown>)[k]));
        if (Object.keys(set).length) {
          await trx.updateTable('suppliers').set(set).where('id', '=', id).execute();
          await this.events.record(trx, {
            type: EventTypes.SupplierUpdated,
            aggregateType: 'supplier',
            aggregateId: id,
            payload: { name: current.name, before: Object.fromEntries(Object.keys(set).map((k) => [k, (current as Record<string, unknown>)[k]])), after: set },
          });
        }
        const today = await this.today(trx);
        const row = await trx.selectFrom('suppliers').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
        return toDto(row, (await this.balances(trx, [id], today)).get(id));
      }),
    );
  }

  /** Money paid to a supplier: settles their oldest bills first. */
  async recordPayment(auth: AuthContext, supplierId: string, dto: SupplierPaymentDto): Promise<SupplierDetailDto> {
    await this.tenantDb.transaction(async (trx) => {
      const id = dto.id ?? uuidv7();
      if (await trx.selectFrom('supplier_transactions').select('id').where('id', '=', id).executeTakeFirst()) return;
      const supplier = await trx.selectFrom('suppliers').select('name').where('id', '=', supplierId).executeTakeFirst();
      if (!supplier) throw new NotFoundException('Supplier not found');
      await trx
        .insertInto('supplier_transactions')
        .values({
          id,
          organization_id: auth.organizationId,
          supplier_id: supplierId,
          type: 'payment',
          amount_kobo: dto.amountMinor,
          method: dto.method,
          reference: dto.reference?.trim() || null,
          note: dto.note?.trim() || null,
          created_by: auth.userId,
          occurred_at: dto.occurredAt ? new Date(dto.occurredAt) : new Date(),
        })
        .execute();
      await this.events.record(trx, {
        type: EventTypes.SupplierPaid,
        aggregateType: 'supplier',
        aggregateId: supplierId,
        payload: { supplierName: supplier.name, amountMinor: dto.amountMinor, method: dto.method, reference: dto.reference ?? null },
      });
    });
    return this.get(auth, supplierId);
  }

  /** Stock going back to a supplier (expired, damaged, wrong): leaves stock and earns a credit. */
  async returnGoods(auth: AuthContext, supplierId: string, dto: SupplierReturnDto): Promise<SupplierReturnResultDto> {
    const approvedBy = await this.approvals.require(auth, 'adjust_stock', dto.managerApproval);
    return this.tenantDb.transaction(async (trx) => {
      const id = dto.id ?? uuidv7();
      if (await this.ledger.batchExists(trx, id)) {
        const credit = await trx.selectFrom('supplier_transactions').select('amount_kobo').where('reference_id', '=', id).where('type', '=', 'credit').executeTakeFirst();
        return { id, stockValueMinor: 0, creditMinor: credit?.amount_kobo ?? 0, replayed: true };
      }
      const supplier = await trx.selectFrom('suppliers').select('name').where('id', '=', supplierId).executeTakeFirst();
      if (!supplier) throw new NotFoundException('Supplier not found');

      const entries: LedgerEntry[] = [];
      for (const i of dto.items) {
        let factor = 1;
        if (i.unitId) {
          const unit = await trx.selectFrom('product_units').select(['factor', 'product_id']).where('id', '=', i.unitId).executeTakeFirst();
          if (unit?.product_id !== i.productId) throw new BadRequestException("That pack size doesn't belong to the product");
          factor = unit.factor;
        }
        entries.push({
          productId: i.productId,
          locationId: dto.locationId,
          type: 'supplier_return',
          quantityDelta: -i.quantity * factor,
          condition: i.condition ?? 'available',
          lotId: i.batchId ?? null,
          reason: dto.reason,
          referenceType: 'supplier_return',
          referenceId: id,
        });
      }
      const results = await this.ledger.record(trx, entries, { organizationId: auth.organizationId, actorId: auth.userId, batchId: id });
      const stockValue = results.reduce((s, r) => s + r.costMinor, 0);
      const credit = dto.creditMinor ?? stockValue;
      if (credit > 0) {
        await trx
          .insertInto('supplier_transactions')
          .values({
            id: uuidv7(),
            organization_id: auth.organizationId,
            supplier_id: supplierId,
            type: 'credit',
            amount_kobo: credit,
            reference_type: 'supplier_return',
            reference_id: id,
            note: dto.reason.trim(),
            created_by: auth.userId,
          })
          .execute();
      }
      await this.events.record(trx, {
        type: EventTypes.SupplierReturn,
        aggregateType: 'supplier',
        aggregateId: supplierId,
        locationId: dto.locationId,
        payload: { supplierName: supplier.name, reason: dto.reason.trim(), approvedBy, stockValueMinor: stockValue, creditMinor: credit, items: dto.items.map((i) => ({ ...i })) },
      });
      return { id, stockValueMinor: stockValue, creditMinor: credit, replayed: false };
    });
  }

  /** A bill for a posted delivery, due per the supplier's terms. Called inside the receipt's transaction. */
  async addBill(trx: Trx, auth: AuthContext, input: { supplierId: string; amountMinor: number; receiptId: string; invoiceNumber: string | null }): Promise<void> {
    if (input.amountMinor <= 0) return;
    const supplier = await trx.selectFrom('suppliers').select('payment_terms_days').where('id', '=', input.supplierId).executeTakeFirstOrThrow();
    const today = await this.today(trx);
    await trx
      .insertInto('supplier_transactions')
      .values({
        id: uuidv7(),
        organization_id: auth.organizationId,
        supplier_id: input.supplierId,
        type: 'bill',
        amount_kobo: input.amountMinor,
        due_date: supplier.payment_terms_days === null ? null : addDays(today, supplier.payment_terms_days),
        reference: input.invoiceNumber,
        reference_type: 'goods_receipt',
        reference_id: input.receiptId,
        created_by: auth.userId,
      })
      .execute();
  }

  private async balances(trx: Trx, ids: string[], today: string) {
    const out = new Map<string, ReturnType<typeof openBills>>();
    if (ids.length === 0) return out;
    const txns = await trx.selectFrom('supplier_transactions').selectAll().where('supplier_id', 'in', ids).execute();
    for (const id of ids) {
      const mine = txns.filter((t) => t.supplier_id === id);
      const bills = mine.filter((t) => t.type === 'bill').map((b) => ({ id: b.id, amountMinor: b.amount_kobo, dueDate: b.due_date, occurredAt: b.occurred_at }));
      const settled = mine.filter((t) => t.type !== 'bill').reduce((s, t) => s + t.amount_kobo, 0);
      out.set(id, openBills(bills, settled, today));
    }
    return out;
  }

  private async today(trx: Trx): Promise<string> {
    const { timezone } = await trx.selectFrom('organizations').select('timezone').executeTakeFirstOrThrow();
    return localParts(new Date(), timezone).date;
  }

  private async phone(trx: Trx, input: string): Promise<string> {
    const { country_code } = await trx.selectFrom('organizations').select('country_code').executeTakeFirstOrThrow();
    const phone = normalizePhone(input, country_code);
    if (!phone) throw new BadRequestException('That phone number is not valid');
    return phone;
  }

  private async friendly<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (pgErrorCode(err) === PG_UNIQUE_VIOLATION) throw new ConflictException('A supplier with this name already exists');
      throw err;
    }
  }
}

function toDto(s: Selectable<DB['suppliers']>, ledger: ReturnType<typeof openBills> | undefined): SupplierDto {
  return {
    id: s.id,
    name: s.name,
    contactName: s.contact_name,
    phone: s.phone,
    email: s.email,
    address: s.address,
    bankName: s.bank_name,
    accountName: s.account_name,
    accountNumber: s.account_number,
    paymentTermsDays: s.payment_terms_days,
    notes: s.notes,
    isActive: s.is_active,
    balanceMinor: ledger?.balanceMinor ?? 0,
    overdueMinor: ledger?.overdueMinor ?? 0,
  };
}
