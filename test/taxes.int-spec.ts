/**
 * Tax guarantees held by the database: a sale's total always equals subtotal − discount + tax
 * added, and the tax snapshot on a sale can never be edited.
 */
import { Kysely, PostgresDialect, type Transaction } from 'kysely';
import { Pool } from 'pg';
import '../src/database/pg-types';
import { uuidv7 } from '../src/common/ids/uuidv7';
import type { DB } from '../src/database/database.types';
import { createMigrator } from '../src/database/migrator';
import { TenantDatabase } from '../src/database/tenant-database.service';

function connect(envVar: string): Kysely<DB> {
  const url = process.env[envVar];
  if (!url) throw new Error(`${envVar} is not set (copy .env.test.example to .env.test)`);
  return new Kysely<DB>({ dialect: new PostgresDialect({ pool: new Pool({ connectionString: url, max: 3 }) }) });
}

const owner = connect('TEST_DATABASE_MIGRATION_URL');
const app = connect('TEST_DATABASE_APP_URL');
const tenantDb = new TenantDatabase(app);
const org = uuidv7();
const loc = uuidv7();
const cashier = uuidv7();
const register = uuidv7();
const session = uuidv7();
const vat = uuidv7();
let n = 1;
const asOrg = <T>(fn: (trx: Transaction<DB>) => Promise<T>): Promise<T> => tenantDb.forOrganization(org, fn);

const sale = (subtotal: number, tax: number, total: number) => {
  const id = uuidv7();
  return asOrg((trx) =>
    trx
      .insertInto('sales')
      .values({
        id, organization_id: org, number: n++, location_id: loc, register_id: register, register_session_id: session, cashier_id: cashier,
        customer_id: null, order_type: 'walk_in', subtotal_kobo: subtotal, tax_kobo: tax, total_kobo: total, paid_kobo: total,
        delivery_address: null, delivery_date: null, delivery_driver_id: null, note: null, approved_by: null, approval_reasons: null,
        occurred_at: new Date(), fulfilment: null,
      })
      .execute(),
  ).then(() => id);
};

beforeAll(async () => {
  const { error } = await createMigrator(owner as unknown as Kysely<unknown>).migrateToLatest();
  if (error) throw error;
  await asOrg(async (trx) => {
    await trx.insertInto('organizations').values({ id: org, name: `Tax Test ${org.slice(-6)}` }).execute();
    await trx.insertInto('locations').values({ id: loc, organization_id: org, name: 'Shop', address: null, phone: null }).execute();
    await trx
      .insertInto('users')
      .values({ id: cashier, organization_id: org, full_name: 'Ada', email: null, phone: null, role: 'cashier', password_hash: null, pin_hash: null, default_location_id: loc })
      .execute();
    await trx.insertInto('registers').values({ id: register, organization_id: org, location_id: loc, name: 'Till 1' }).execute();
    await trx.insertInto('register_sessions').values({ id: session, organization_id: org, register_id: register, location_id: loc, user_id: cashier, opening_float_kobo: 0 }).execute();
    await trx.insertInto('taxes').values({ id: vat, organization_id: org, name: 'VAT', rate_type: 'percent', rate_bps: 750, amount_kobo: null, application: 'exclusive' }).execute();
  });
});

afterAll(async () => {
  await Promise.all([owner.destroy(), app.destroy()]);
});

it('the total must include the tax added at checkout', async () => {
  await expect(sale(100_000, 7_500, 107_500)).resolves.toBeDefined();
  await expect(sale(100_000, 7_500, 100_000)).rejects.toMatchObject({ code: '23514' });
});

it('a percentage tax needs a rate, and a fixed one an amount', async () => {
  await expect(
    asOrg((trx) => trx.insertInto('taxes').values({ id: uuidv7(), organization_id: org, name: 'Broken', rate_type: 'percent', rate_bps: null, amount_kobo: 100, application: 'exclusive' }).execute()),
  ).rejects.toMatchObject({ code: '23514' });
});

it("a sale's tax snapshot cannot be edited", async () => {
  const saleId = await sale(100_000, 7_500, 107_500);
  await asOrg((trx) =>
    trx
      .insertInto('sale_taxes')
      .values({ id: uuidv7(), organization_id: org, sale_id: saleId, tax_id: vat, name: 'VAT', rate_type: 'percent', rate_bps: 750, amount_kobo: null, application: 'exclusive', taxable_kobo: 100_000, tax_kobo: 7_500 })
      .execute(),
  );
  await expect(asOrg((trx) => trx.updateTable('sale_taxes').set({ tax_kobo: 0 }).where('sale_id', '=', saleId).execute())).rejects.toBeDefined();
});
