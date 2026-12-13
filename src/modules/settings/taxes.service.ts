import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import type { Transaction } from 'kysely';
import type { AuthContext } from '../../auth/auth.types';
import { PG_FOREIGN_KEY_VIOLATION, PG_UNIQUE_VIOLATION, pgErrorCode } from '../../common/db/pg-errors';
import { uuidv7 } from '../../common/ids/uuidv7';
import { formatMoney } from '../../common/money';
import type { DB } from '../../database/database.types';
import { TenantDatabase } from '../../database/tenant-database.service';
import { EventPublisher } from '../../events/event-publisher.service';
import { EventTypes } from '../../events/event-types';
import type { CreateTaxDto, TaxDto, UpdateTaxDto } from './dto/taxes.dto';
import { computeTaxes, type TaxDef } from './taxes';

/** The active taxes, as sales and offline tills apply them. */
export async function activeTaxDefs(trx: Transaction<DB>): Promise<TaxDef[]> {
  return (await loadTaxes(trx)).filter((t) => t.isActive);
}

async function loadTaxes(trx: Transaction<DB>, id?: string): Promise<(TaxDef & { isActive: boolean })[]> {
  const [taxes, products] = await Promise.all([
    trx.selectFrom('taxes').selectAll().$if(!!id, (qb) => qb.where('id', '=', id!)).orderBy('created_at').execute(),
    trx.selectFrom('tax_products').select(['tax_id', 'product_id']).$if(!!id, (qb) => qb.where('tax_id', '=', id!)).execute(),
  ]);
  return taxes.map((t) => ({
    id: t.id,
    name: t.name,
    rateType: t.rate_type,
    rateBps: t.rate_bps,
    amountMinor: t.amount_kobo,
    application: t.application,
    scope: t.scope,
    categories: t.categories,
    productIds: products.filter((p) => p.tax_id === t.id).map((p) => p.product_id),
    isActive: t.is_active,
  }));
}

@Injectable()
export class TaxesService {
  constructor(
    private readonly tenantDb: TenantDatabase,
    private readonly events: EventPublisher,
  ) {}

  async list(): Promise<TaxDto[]> {
    return this.tenantDb.transaction(async (trx) => {
      const currency = await this.currency(trx);
      return (await loadTaxes(trx)).map((t) => toDto(t, currency));
    });
  }

  async create(auth: AuthContext, dto: CreateTaxDto): Promise<TaxDto> {
    const scope = dto.scope ?? 'all';
    validateScope(scope, dto.categories, dto.productIds);
    return this.friendly(() =>
      this.tenantDb.transaction(async (trx) => {
        const id = uuidv7();
        await trx
          .insertInto('taxes')
          .values({
            id,
            organization_id: auth.organizationId,
            name: dto.name.trim(),
            rate_type: dto.rateType,
            rate_bps: dto.rateType === 'percent' ? dto.rateBps! : null,
            amount_kobo: dto.rateType === 'fixed' ? dto.amountMinor! : null,
            application: dto.application,
            scope,
            categories: scope === 'categories' ? dto.categories! : [],
          })
          .execute();
        await this.setProducts(trx, auth.organizationId, id, scope === 'products' ? dto.productIds! : []);
        const [tax] = await loadTaxes(trx, id);
        await this.events.record(trx, { type: EventTypes.TaxCreated, aggregateType: 'tax', aggregateId: id, payload: { after: snapshot(tax!) } });
        return toDto(tax!, await this.currency(trx));
      }),
    );
  }

  async update(auth: AuthContext, id: string, dto: UpdateTaxDto): Promise<TaxDto> {
    return this.friendly(() =>
      this.tenantDb.transaction(async (trx) => {
        const [before] = await loadTaxes(trx, id);
        if (!before) throw new NotFoundException('Tax not found');
        const scope = dto.scope ?? before.scope;
        const categories = dto.categories ?? before.categories;
        const productIds = dto.productIds ?? before.productIds;
        validateScope(scope, categories, productIds);
        if (dto.rateBps !== undefined && before.rateType !== 'percent') throw new BadRequestException('This is a fixed-amount tax; set amountMinor');
        if (dto.amountMinor !== undefined && before.rateType !== 'fixed') throw new BadRequestException('This is a percentage tax; set rateBps');

        await trx
          .updateTable('taxes')
          .set({
            ...(dto.name !== undefined ? { name: dto.name.trim() } : {}),
            ...(dto.rateBps !== undefined ? { rate_bps: dto.rateBps } : {}),
            ...(dto.amountMinor !== undefined ? { amount_kobo: dto.amountMinor } : {}),
            ...(dto.application !== undefined ? { application: dto.application } : {}),
            ...(dto.isActive !== undefined ? { is_active: dto.isActive } : {}),
            scope,
            categories: scope === 'categories' ? categories : [],
          })
          .where('id', '=', id)
          .execute();
        await this.setProducts(trx, auth.organizationId, id, scope === 'products' ? productIds : []);
        const [after] = await loadTaxes(trx, id);
        await this.events.record(trx, {
          type: EventTypes.TaxUpdated,
          aggregateType: 'tax',
          aggregateId: id,
          payload: { name: after!.name, before: snapshot(before), after: snapshot(after!) },
        });
        return toDto(after!, await this.currency(trx));
      }),
    );
  }

  private async setProducts(trx: Transaction<DB>, organizationId: string, taxId: string, productIds: string[]): Promise<void> {
    await trx.deleteFrom('tax_products').where('tax_id', '=', taxId).execute();
    if (productIds.length) {
      await trx.insertInto('tax_products').values(productIds.map((product_id) => ({ organization_id: organizationId, tax_id: taxId, product_id }))).execute();
    }
  }

  private async currency(trx: Transaction<DB>): Promise<string> {
    return (await trx.selectFrom('organizations').select('currency').executeTakeFirstOrThrow()).currency;
  }

  private async friendly<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      const code = pgErrorCode(err);
      if (code === PG_UNIQUE_VIOLATION) throw new ConflictException('A tax with this name already exists');
      if (code === PG_FOREIGN_KEY_VIOLATION) throw new BadRequestException('Unknown product');
      throw err;
    }
  }
}

function validateScope(scope: string, categories?: string[], productIds?: string[]): void {
  if (scope === 'categories' && !categories?.length) throw new BadRequestException('Choose at least one category');
  if (scope === 'products' && !productIds?.length) throw new BadRequestException('Choose at least one product');
}

function snapshot(t: TaxDef & { isActive: boolean }) {
  return { name: t.name, rateType: t.rateType, rateBps: t.rateBps, amountMinor: t.amountMinor, application: t.application, scope: t.scope, categories: t.categories, productIds: t.productIds, isActive: t.isActive };
}

/** Includes a worked example, as the design brief asks for under each tax. */
function toDto(t: TaxDef & { isActive: boolean }, currency: string): TaxDto {
  const price = 10 ** (Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits ?? 2) * 1000;
  const r = computeTaxes([{ productId: 'x', category: null, quantity: 1, netMinor: price }], [{ ...t, scope: 'all' }]);
  const m = (v: number) => formatMoney(v, currency);
  const example =
    t.application === 'exclusive'
      ? `A ${m(price)} item: customer pays ${m(price + r.addedMinor)} (${m(r.addedMinor)} ${t.name})`
      : `A ${m(price)} item: customer pays ${m(price)}, of which ${m(r.includedMinor)} is ${t.name}`;
  return { ...snapshot(t), id: t.id, example };
}
