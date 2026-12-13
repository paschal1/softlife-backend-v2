import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { sql, type Selectable, type Transaction, type Updateable } from 'kysely';
import type { AuthContext } from '../../auth/auth.types';
import { PG_UNIQUE_VIOLATION, pgErrorCode } from '../../common/db/pg-errors';
import { uuidv7 } from '../../common/ids/uuidv7';
import { decodeCursor, encodeCursor, likeEscape } from '../../common/pagination';
import { callingCode, normalizePhone } from '../../common/phone';
import type { CustomersTable, DB } from '../../database/database.types';
import { TenantDatabase } from '../../database/tenant-database.service';
import { EventPublisher } from '../../events/event-publisher.service';
import { EventTypes } from '../../events/event-types';
import { OrgPolicies } from '../settings/org-policies.service';
import type { CreateCustomerDto, CustomerDto, CustomerPageDto, ListCustomersQueryDto, UpdateCustomerDto } from './dto/customers.dto';

type Trx = Transaction<DB>;
type CustomerRow = Selectable<CustomersTable> & { balance_kobo: number | null; outstanding_debt: number | null };

@Injectable()
export class CustomersService {
  constructor(
    private readonly tenantDb: TenantDatabase,
    private readonly events: EventPublisher,
    private readonly policies: OrgPolicies,
  ) {}

  async create(auth: AuthContext, dto: CreateCustomerDto): Promise<CustomerDto> {
    // CUST-02: tags drive wholesale pricing, and limits drive credit exposure, so they are not cashier decisions.
    if (dto.type && dto.type !== 'retail' && !auth.permissions.has('customers.manage')) {
      throw new ForbiddenException("Your role can't tag customers as wholesale, VIP or staff");
    }
    if ((dto.creditLimitMinor !== undefined || dto.creditTermsDays !== undefined) && !auth.permissions.has('credit.limits')) {
      throw new ForbiddenException("Your role can't set credit limits or terms");
    }
    const { required } = await this.policies.get(auth.organizationId);
    const missing = [
      required.customerPhone && !dto.phone ? 'phone number' : null,
      required.customerAddress && !dto.address?.trim() ? 'address' : null,
      required.customerEmail && !dto.email ? 'email' : null,
    ].filter(Boolean);
    if (missing.length > 0) throw new BadRequestException(`This business requires a customer ${missing.join(', ')}`);

    return this.withFriendlyErrors(() =>
      this.tenantDb.transaction(async (trx) => {
        if (dto.id) {
          const existing = await trx.selectFrom('customers').select('id').where('id', '=', dto.id).executeTakeFirst();
          if (existing) return this.load(trx, existing.id);
        }
        const id = dto.id ?? uuidv7();
        const country = await this.country(trx);
        const phone = dto.phone ? normalizePhone(dto.phone, country) : null;
        if (dto.phone && !phone) throw new BadRequestException('That phone number is not valid');

        await trx
          .insertInto('customers')
          .values({
            id,
            organization_id: auth.organizationId,
            name: dto.name.trim(),
            phone,
            email: dto.email?.trim().toLowerCase() || null,
            type: dto.type ?? 'retail',
            address: dto.address?.trim() || null,
            credit_limit_kobo: dto.creditLimitMinor ?? null,
            credit_terms_days: dto.creditTermsDays ?? null,
            notes: dto.notes?.trim() || null,
            created_by: auth.userId,
          })
          .execute();

        const customer = await this.load(trx, id);
        await this.events.record(trx, {
          type: EventTypes.CustomerCreated,
          aggregateType: 'customer',
          aggregateId: id,
          payload: {
            after: {
              name: customer.name,
              phone: customer.phone,
              type: customer.type,
              creditLimitMinor: customer.creditLimitMinor,
            },
          },
        });
        return customer;
      }),
    );
  }

  async update(auth: AuthContext, id: string, dto: UpdateCustomerDto): Promise<CustomerDto> {
    if ((dto.type !== undefined || dto.isActive !== undefined) && !auth.permissions.has('customers.manage')) {
      throw new ForbiddenException("Your role can't change a customer's type or status");
    }
    if ((dto.creditLimitMinor !== undefined || dto.creditTermsDays !== undefined) && !auth.permissions.has('credit.limits')) {
      throw new ForbiddenException("Your role can't set credit limits or terms");
    }
    const { required } = await this.policies.get(auth.organizationId);
    if ((required.customerPhone && dto.phone === null) || (required.customerAddress && dto.address === null) || (required.customerEmail && dto.email === null)) {
      throw new BadRequestException("This business requires that detail, so it can't be removed");
    }

    return this.withFriendlyErrors(() =>
      this.tenantDb.transaction(async (trx) => {
        const current = await trx.selectFrom('customers').selectAll().where('id', '=', id).forUpdate().executeTakeFirst();
        if (!current) throw new NotFoundException('Customer not found');

        const next: Updateable<CustomersTable> = {};
        if (dto.name !== undefined) next.name = dto.name.trim();
        if (dto.phone !== undefined) {
          next.phone = dto.phone === null ? null : normalizePhone(dto.phone, await this.country(trx));
          if (dto.phone !== null && !next.phone) throw new BadRequestException('That phone number is not valid');
        }
        if (dto.email !== undefined) next.email = dto.email?.trim().toLowerCase() || null;
        if (dto.type !== undefined) next.type = dto.type;
        if (dto.address !== undefined) next.address = dto.address?.trim() || null;
        if (dto.creditLimitMinor !== undefined) next.credit_limit_kobo = dto.creditLimitMinor;
        if (dto.creditTermsDays !== undefined) next.credit_terms_days = dto.creditTermsDays;
        if (dto.notes !== undefined) next.notes = dto.notes?.trim() || null;
        if (dto.isActive !== undefined) next.is_active = dto.isActive;

        const before: Record<string, unknown> = {};
        const after: Record<string, unknown> = {};
        for (const [column, value] of Object.entries(next)) {
          const old = current[column as keyof typeof current];
          if (old === value) {
            delete (next as Record<string, unknown>)[column];
          } else {
            before[column] = old;
            after[column] = value;
          }
        }

        if (Object.keys(next).length > 0) {
          await trx.updateTable('customers').set(next).where('id', '=', id).execute();
          await this.events.record(trx, {
            type: EventTypes.CustomerUpdated,
            aggregateType: 'customer',
            aggregateId: id,
            payload: { before, after },
          });
        }
        return this.load(trx, id);
      }),
    );
  }

  /** CUST-01: find a customer at checkout by name or any form of their phone number. */
  async list(query: ListCustomersQueryDto): Promise<CustomerPageDto> {
    const limit = query.limit ?? 50;
    const cursor = query.cursor ? decodeCursor(query.cursor, 2) : null;
    const search = query.search?.trim();
    const namePattern = search ? `%${likeEscape(search)}%` : null;
    return this.tenantDb.transaction(async (trx) => {
      const phoneDigits = search ? phoneNeedle(search, callingCode(await this.country(trx)) ?? '') : null;
      const defaultLimit = await this.defaultCreditLimit(trx);
      const rows = await this.baseQuery(trx)
        .$if(query.includeInactive !== 'true', (qb) => qb.where('c.is_active', '=', true))
        .$if(!!query.type, (qb) => qb.where('c.type', '=', query.type!))
        .$if(namePattern !== null, (qb) =>
          qb.where((eb) =>
            eb.or([
              eb('c.name', 'ilike', namePattern!),
              ...(phoneDigits ? [eb('c.phone', 'like', `%${phoneDigits}%`)] : []),
            ]),
          ),
        )
        .$if(cursor !== null, (qb) => qb.where((eb) => eb(eb.refTuple('c.name', 'c.id'), '>', eb.tuple(cursor![0]!, cursor![1]!))))
        .orderBy('c.name')
        .orderBy('c.id')
        .limit(limit + 1)
        .execute();

      const page = rows.slice(0, limit);
      const last = page[page.length - 1];
      return {
        items: page.map((r) => toDto(r, defaultLimit)),
        nextCursor: rows.length > limit && last ? encodeCursor([last.name, last.id]) : null,
      };
    });
  }

  async get(id: string): Promise<CustomerDto> {
    return this.tenantDb.transaction((trx) => this.load(trx, id));
  }

  /** Also used by Sales for credit checks. */
  async load(trx: Trx, id: string): Promise<CustomerDto> {
    const row = await this.baseQuery(trx).where('c.id', '=', id).executeTakeFirst();
    if (!row) throw new NotFoundException('Customer not found');
    return toDto(row, await this.defaultCreditLimit(trx));
  }

  private baseQuery(trx: Trx) {
    return trx
      .selectFrom('customers as c')
      .leftJoin('customer_wallets as w', 'w.customer_id', 'c.id')
      .leftJoin(
        (eb) =>
          eb
            .selectFrom('debt_records')
            .select(['customer_id', sql<number>`sum(amount_kobo - paid_kobo)::bigint`.as('outstanding_debt')])
            .where('status', '=', 'open')
            .groupBy('customer_id')
            .as('d'),
        (join) => join.onRef('d.customer_id', '=', 'c.id'),
      )
      .selectAll('c')
      .select(['w.balance_kobo', 'd.outstanding_debt']);
  }

  private async country(trx: Trx): Promise<string> {
    return (await trx.selectFrom('organizations').select('country_code').executeTakeFirstOrThrow()).country_code;
  }

  private async defaultCreditLimit(trx: Trx): Promise<{ limit: number | null; terms: number | null }> {
    const org = await trx.selectFrom('organizations').select(['default_credit_limit_kobo', 'default_credit_terms_days']).executeTakeFirstOrThrow();
    return { limit: org.default_credit_limit_kobo, terms: org.default_credit_terms_days };
  }

  private async withFriendlyErrors<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (pgErrorCode(err) === PG_UNIQUE_VIOLATION) {
        throw new ConflictException('Another customer already has this phone number');
      }
      throw err;
    }
  }
}

/**
 * Partial phone search in any country: in NG, "0803 123", "+234803123" and "803123" all find
 * +2348031234567 (drop the country's calling code or the local leading zero).
 */
function phoneNeedle(search: string, countryCallingCode: string): string | null {
  let digits = search.replace(/\D/g, '');
  if (digits.length < 4) return null;
  if (countryCallingCode && digits.startsWith(countryCallingCode)) digits = digits.slice(countryCallingCode.length);
  else if (digits.startsWith('0')) digits = digits.slice(1);
  return digits.length > 0 ? digits : null;
}

function toDto(r: CustomerRow, defaults: { limit: number | null; terms: number | null }): CustomerDto {
  return {
    id: r.id,
    name: r.name,
    phone: r.phone,
    email: r.email,
    type: r.type,
    address: r.address,
    creditLimitMinor: r.credit_limit_kobo,
    effectiveCreditLimitMinor: r.credit_limit_kobo ?? defaults.limit,
    creditTermsDays: r.credit_terms_days,
    effectiveCreditTermsDays: r.credit_terms_days ?? defaults.terms,
    walletBalanceMinor: r.balance_kobo ?? 0,
    outstandingDebtMinor: Number(r.outstanding_debt ?? 0),
    notes: r.notes,
    isActive: r.is_active,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

