/**
 * Custom order guarantees held by the database: the total must add up, the amount paid follows
 * the payments ledger and can't be edited by hand, accepted work is fixed, and delivered or
 * cancelled orders are final.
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
const user = uuidv7();
const customer = uuidv7();
let n = 1;
const asOrg = <T>(fn: (trx: Transaction<DB>) => Promise<T>): Promise<T> => tenantDb.forOrganization(org, fn);

const order = async (total = 1_000_000, status: 'quote' | 'confirmed' = 'quote') => {
  const id = uuidv7();
  await asOrg((trx) =>
    trx.insertInto('custom_orders').values({
      id, organization_id: org, number: n++, customer_id: customer, location_id: loc, status, title: null, note: null, due_date: null, valid_until: null,
      subtotal_kobo: total, total_kobo: total, created_by: user, confirmed_at: null, ready_at: null, delivered_at: null, delivered_by: null, delivery_note: null, cancelled_at: null, cancel_reason: null,
    }).execute(),
  );
  return id;
};
const pay = (orderId: string, type: 'payment' | 'refund', amount: number) =>
  asOrg((trx) => trx.insertInto('custom_order_payments').values({ id: uuidv7(), organization_id: org, order_id: orderId, type, amount_kobo: amount, method: 'cash', reference: null, note: null, created_by: user }).execute());
const paid = (id: string) => asOrg((trx) => trx.selectFrom('custom_orders').select('paid_kobo').where('id', '=', id).executeTakeFirstOrThrow()).then((r) => r.paid_kobo);

beforeAll(async () => {
  const { error } = await createMigrator(owner as unknown as Kysely<unknown>).migrateToLatest();
  if (error) throw error;
  await asOrg(async (trx) => {
    await trx.insertInto('organizations').values({ id: org, name: `Orders Test ${org.slice(-6)}` }).execute();
    await trx.insertInto('locations').values({ id: loc, organization_id: org, name: 'Print shop', address: null, phone: null }).execute();
    await trx.insertInto('users').values({ id: user, organization_id: org, full_name: 'Ada', email: null, phone: null, role: 'owner', password_hash: null, pin_hash: null, default_location_id: loc }).execute();
    await trx.insertInto('customers').values({ id: customer, organization_id: org, name: 'Acme Ltd', phone: null, email: null, address: null, type: 'retail', credit_limit_kobo: null, credit_terms_days: null, notes: null } as never).execute();
  });
});

afterAll(async () => {
  await Promise.all([owner.destroy(), app.destroy()]);
});

it('the total must equal subtotal − discount + tax', async () => {
  await expect(
    asOrg((trx) => trx.insertInto('custom_orders').values({ id: uuidv7(), organization_id: org, number: n++, customer_id: customer, location_id: loc, status: 'quote', title: null, note: null, due_date: null, valid_until: null, subtotal_kobo: 1000, total_kobo: 999, created_by: user, confirmed_at: null, ready_at: null, delivered_at: null, delivered_by: null, delivery_note: null, cancelled_at: null, cancel_reason: null }).execute()),
  ).rejects.toMatchObject({ code: '23514' });
});

it('the amount paid follows the payments ledger, including refunds', async () => {
  const id = await order();
  await pay(id, 'payment', 500_000);
  await pay(id, 'payment', 100_000);
  await pay(id, 'refund', 200_000);
  expect(await paid(id)).toBe(400_000);
});

it('nobody can edit the amount paid by hand, or refund more than was paid', async () => {
  const id = await order();
  await expect(asOrg((trx) => trx.updateTable('custom_orders').set({ paid_kobo: 999 }).where('id', '=', id).execute())).rejects.toMatchObject({ code: '23514' });
  await pay(id, 'payment', 100);
  await expect(pay(id, 'refund', 101)).rejects.toMatchObject({ code: '23514' });
});

it('the payments ledger cannot be edited or deleted', async () => {
  const id = await order();
  await pay(id, 'payment', 100);
  await expect(asOrg((trx) => trx.updateTable('custom_order_payments').set({ amount_kobo: 1 }).where('order_id', '=', id).execute())).rejects.toBeDefined();
  await expect(asOrg((trx) => trx.deleteFrom('custom_order_payments').where('order_id', '=', id).execute())).rejects.toBeDefined();
});

it('lines can change on a quote, never after it is accepted', async () => {
  const id = await order(1000);
  const line = (n: number) => asOrg((trx) => trx.insertInto('custom_order_lines').values({ id: uuidv7(), organization_id: org, order_id: id, line_no: n, product_id: null, description: 'Polo', quantity: 10, unit_price_kobo: 100, line_total_kobo: 1000, customisation: null }).execute());
  await expect(line(1)).resolves.toBeDefined();
  await asOrg((trx) => trx.updateTable('custom_orders').set({ status: 'confirmed' }).where('id', '=', id).execute());
  await expect(line(2)).rejects.toMatchObject({ code: '23514' });
});

it('an accepted order\'s price is fixed, and delivered or cancelled orders are final', async () => {
  const id = await order(1000, 'confirmed');
  await expect(asOrg((trx) => trx.updateTable('custom_orders').set({ subtotal_kobo: 2000, total_kobo: 2000 }).where('id', '=', id).execute())).rejects.toMatchObject({ code: '23514' });
  await asOrg((trx) => trx.updateTable('custom_orders').set({ status: 'cancelled' }).where('id', '=', id).execute());
  await expect(asOrg((trx) => trx.updateTable('custom_orders').set({ status: 'confirmed' }).where('id', '=', id).execute())).rejects.toMatchObject({ code: '23514' });
});
