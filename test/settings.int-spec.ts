/**
 * Settings rules the database enforces: the currency can't change once money is recorded,
 * cash can't be switched off, and a business has at most one default bank account.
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
const asOrg = <T>(fn: (trx: Transaction<DB>) => Promise<T>): Promise<T> => tenantDb.forOrganization(org, fn);

beforeAll(async () => {
  const { error } = await createMigrator(owner as unknown as Kysely<unknown>).migrateToLatest();
  if (error) throw error;
  await asOrg(async (trx) => {
    await trx.insertInto('organizations').values({ id: org, name: `Settings Test ${org.slice(-6)}` }).execute();
    await trx.insertInto('locations').values({ id: loc, organization_id: org, name: 'Shop', address: null, phone: null }).execute();
    await trx
      .insertInto('users')
      .values({ id: cashier, organization_id: org, full_name: 'Tolu', email: null, phone: null, role: 'cashier', password_hash: null, pin_hash: null, default_location_id: loc })
      .execute();
  });
});

afterAll(async () => {
  await Promise.all([owner.destroy(), app.destroy()]);
});

it('the currency can change before any sale, and never after', async () => {
  await asOrg((trx) => trx.updateTable('organizations').set({ currency: 'GHS' }).execute());
  await asOrg((trx) => trx.updateTable('organizations').set({ currency: 'NGN' }).execute());

  const register = uuidv7();
  const session = uuidv7();
  await asOrg(async (trx) => {
    await trx.insertInto('registers').values({ id: register, organization_id: org, location_id: loc, name: 'Till 1' }).execute();
    await trx.insertInto('register_sessions').values({ id: session, organization_id: org, register_id: register, location_id: loc, user_id: cashier, opening_float_kobo: 0 }).execute();
    await trx
      .insertInto('sales')
      .values({
        id: uuidv7(), organization_id: org, number: 1, location_id: loc, register_id: register, register_session_id: session, cashier_id: cashier,
        customer_id: null, order_type: 'walk_in', subtotal_kobo: 100, total_kobo: 100, paid_kobo: 100, delivery_address: null, delivery_date: null,
        delivery_driver_id: null, note: null, approved_by: null, approval_reasons: null, occurred_at: new Date(), fulfilment: null,
      })
      .execute();
  });
  await expect(asOrg((trx) => trx.updateTable('organizations').set({ currency: 'GHS' }).execute())).rejects.toMatchObject({ code: '23514' });
});

it('cash can never be switched off', async () => {
  await expect(asOrg((trx) => trx.updateTable('organizations').set({ enabled_payment_methods: ['transfer'] }).execute())).rejects.toMatchObject({ code: '23514' });
});

it('only one active default bank account', async () => {
  const account = (n: string, isDefault: boolean) =>
    asOrg((trx) =>
      trx
        .insertInto('bank_accounts')
        .values({ id: uuidv7(), organization_id: org, bank_name: 'Access Bank', bank_code: null, account_name: 'Aqua Pure', account_number: n, is_default: isDefault })
        .execute(),
    );
  await account('0123456789', true);
  await account('9876543210', false);
  await expect(account('5555555555', true)).rejects.toMatchObject({ code: '23505' });
});

it('opening and closing times must differ', async () => {
  await expect(
    asOrg((trx) => trx.insertInto('location_hours').values({ organization_id: org, location_id: loc, weekday: 1, opens_at: '09:00', closes_at: '09:00' }).execute()),
  ).rejects.toMatchObject({ code: '23514' });
});
