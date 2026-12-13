/**
 * Procurement and stock-control guarantees held by the database: what is owed to suppliers is
 * an append-only ledger, a delivery line must contain something, a transfer can't receive more
 * than was sent, and stock returned to a supplier always leaves stock.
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
const loc2 = uuidv7();
const user = uuidv7();
const product = uuidv7();
const supplier = uuidv7();
const asOrg = <T>(fn: (trx: Transaction<DB>) => Promise<T>): Promise<T> => tenantDb.forOrganization(org, fn);

beforeAll(async () => {
  const { error } = await createMigrator(owner as unknown as Kysely<unknown>).migrateToLatest();
  if (error) throw error;
  await asOrg(async (trx) => {
    await trx.insertInto('organizations').values({ id: org, name: `Procurement Test ${org.slice(-6)}` }).execute();
    await trx.insertInto('locations').values([
      { id: loc, organization_id: org, name: 'Factory', address: null, phone: null },
      { id: loc2, organization_id: org, name: 'Outlet', address: null, phone: null },
    ]).execute();
    await trx.insertInto('users').values({ id: user, organization_id: org, full_name: 'Ada', email: null, phone: null, role: 'owner', password_hash: null, pin_hash: null, default_location_id: loc }).execute();
    await trx.insertInto('products').values({ id: product, organization_id: org, name: 'Preforms', sku: null, barcode: null, category: null, unit: 'piece', selling_price_kobo: 0, wholesale_price_kobo: null, reorder_level: null }).execute();
    await trx.insertInto('suppliers').values({ id: supplier, organization_id: org, name: 'Bottle Co', contact_name: null, phone: null, email: null, address: null, bank_name: null, account_name: null, account_number: null, payment_terms_days: 30, notes: null }).execute();
  });
});

afterAll(async () => {
  await Promise.all([owner.destroy(), app.destroy()]);
});

it('supplier balances are an append-only ledger', async () => {
  const id = uuidv7();
  await asOrg((trx) => trx.insertInto('supplier_transactions').values({ id, organization_id: org, supplier_id: supplier, type: 'bill', amount_kobo: 500_000, due_date: '2026-11-01', method: null, reference: 'INV-1', reference_type: null, reference_id: null, note: null, created_by: user }).execute());
  await expect(asOrg((trx) => trx.updateTable('supplier_transactions').set({ amount_kobo: 1 }).where('id', '=', id).execute())).rejects.toBeDefined();
  await expect(asOrg((trx) => trx.deleteFrom('supplier_transactions').where('id', '=', id).execute())).rejects.toBeDefined();
});

it('a payment must say how it was paid', async () => {
  await expect(
    asOrg((trx) => trx.insertInto('supplier_transactions').values({ id: uuidv7(), organization_id: org, supplier_id: supplier, type: 'payment', amount_kobo: 100, due_date: null, method: null, reference: null, reference_type: null, reference_id: null, note: null, created_by: user }).execute()),
  ).rejects.toMatchObject({ code: '23514' });
});

it('a delivery line must contain something, good or damaged', async () => {
  const receipt = uuidv7();
  await asOrg((trx) => trx.insertInto('goods_receipts').values({ id: receipt, organization_id: org, number: 1, location_id: loc, supplier_id: supplier, supplier_name: 'Bottle Co', purchase_order_id: null, invoice_number: null, invoice_total_kobo: null, status: 'pending_approval', note: null, submitted_by: user, decided_by: null, decided_at: null, decision_note: null }).execute());
  const line = (quantity: number, damaged: number, n: number) =>
    asOrg((trx) => trx.insertInto('goods_receipt_lines').values({ id: uuidv7(), organization_id: org, goods_receipt_id: receipt, line_no: n, product_id: product, product_unit_id: null, unit_name: 'piece', unit_factor: 1, quantity, damaged_quantity: damaged, unit_cost_kobo: 2_500, batch_number: null, expiry_date: null, purchase_order_line_id: null }).execute());
  await expect(line(0, 5, 1)).resolves.toBeDefined(); // all damaged is still a delivery
  await expect(line(0, 0, 2)).rejects.toMatchObject({ code: '23514' });
});

it('a transfer line cannot receive more than was sent', async () => {
  const transfer = uuidv7();
  await asOrg((trx) => trx.insertInto('stock_transfers').values({ id: transfer, organization_id: org, number: 1, from_location_id: loc, to_location_id: loc2, status: 'in_transit', note: null, created_by: user, decided_by: null, decided_at: null, decision_note: null, sent_at: new Date(), received_by: null, received_at: null }).execute());
  await expect(
    asOrg((trx) => trx.insertInto('stock_transfer_lines').values({ id: uuidv7(), organization_id: org, stock_transfer_id: transfer, product_id: product, requested_lot_id: null, source_lot_id: null, batch_number: null, expiry_date: null, unit_cost: 2_500, quantity: 10, quantity_received: 11, difference_reason: null }).execute()),
  ).rejects.toMatchObject({ code: '23514' });
});

it('stock returned to a supplier always leaves stock', async () => {
  await expect(
    asOrg((trx) => trx.insertInto('stock_movements').values({ id: uuidv7(), organization_id: org, batch_id: uuidv7(), product_id: product, location_id: loc, type: 'supplier_return', quantity_delta: 5, unit_cost_kobo: null, cost_kobo: null, lot_id: null, reason: 'Wrong', reference_type: null, reference_id: null, created_by: user }).execute()),
  ).rejects.toMatchObject({ code: '23514' });
});
