/**
 * Lot guarantees held by the database: lot quantities follow the ledger exactly, can never go
 * below zero, condition changes must name a lot, and damaged stock leaves "available".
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
const product = uuidv7();
const lot = uuidv7();
const asOrg = <T>(fn: (trx: Transaction<DB>) => Promise<T>): Promise<T> => tenantDb.forOrganization(org, fn);

const move = (type: 'opening' | 'sale' | 'condition_change' | 'wastage', quantity: number, condition: 'available' | 'damaged' = 'available', lotId: string | null = lot) =>
  asOrg((trx) =>
    trx
      .insertInto('stock_movements')
      .values({
        id: uuidv7(), organization_id: org, batch_id: uuidv7(), product_id: product, location_id: loc, type, quantity_delta: quantity,
        unit_cost_kobo: null, cost_kobo: null, lot_id: lotId, condition, reason: type === 'wastage' ? 'Crushed' : null,
        reference_type: null, reference_id: null, created_by: null,
      })
      .execute(),
  );
const levels = () =>
  asOrg(async (trx) => ({
    available: (await trx.selectFrom('stock_levels').select('quantity').where('product_id', '=', product).executeTakeFirst())?.quantity ?? 0,
    lot: Object.fromEntries((await trx.selectFrom('stock_lot_levels').select(['condition', 'quantity']).where('lot_id', '=', lot).execute()).map((r) => [r.condition, r.quantity])),
  }));

beforeAll(async () => {
  const { error } = await createMigrator(owner as unknown as Kysely<unknown>).migrateToLatest();
  if (error) throw error;
  await asOrg(async (trx) => {
    await trx.insertInto('organizations').values({ id: org, name: `Lots Test ${org.slice(-6)}` }).execute();
    await trx.insertInto('locations').values({ id: loc, organization_id: org, name: 'Shop', address: null, phone: null }).execute();
    await trx
      .insertInto('products')
      .values({ id: product, organization_id: org, name: 'Paracetamol', sku: null, barcode: null, category: null, unit: 'tablet', selling_price_kobo: 5_000, wholesale_price_kobo: null, reorder_level: null })
      .execute();
    await trx
      .insertInto('stock_lots')
      .values({ id: lot, organization_id: org, product_id: product, location_id: loc, batch_number: 'B1', expiry_date: '2027-01-31', unit_cost: 3_000, received_quantity: 10, source: 'purchase', origin_lot_id: null, supplier_name: null })
      .execute();
  });
});

afterAll(async () => {
  await Promise.all([owner.destroy(), app.destroy()]);
});

it('lot quantities follow the ledger', async () => {
  await move('opening', 10);
  await move('sale', -4);
  expect(await levels()).toEqual({ available: 6, lot: { available: 6 } });
});

it('a lot can never go below zero', async () => {
  await expect(move('sale', -7)).rejects.toMatchObject({ code: '23514' });
});

it('damaged stock leaves "available" but stays on the lot until written off', async () => {
  await asOrg(async (trx) => {
    const batch = uuidv7();
    const base = { organization_id: org, batch_id: batch, product_id: product, location_id: loc, type: 'condition_change' as const, unit_cost_kobo: null, cost_kobo: null, lot_id: lot, reason: 'Crushed', reference_type: null, reference_id: null, created_by: null };
    await trx.insertInto('stock_movements').values([
      { ...base, id: uuidv7(), quantity_delta: -2, condition: 'available' },
      { ...base, id: uuidv7(), quantity_delta: 2, condition: 'damaged' },
    ]).execute();
  });
  expect(await levels()).toEqual({ available: 4, lot: { available: 4, damaged: 2 } });
  await move('wastage', -2, 'damaged');
  expect(await levels()).toEqual({ available: 4, lot: { available: 4, damaged: 0 } });
});

it('condition changes must name a lot', async () => {
  await expect(move('condition_change', -1, 'available', null)).rejects.toMatchObject({ code: '23514' });
});

it('the app cannot edit lot quantities or a lot\'s cost directly', async () => {
  await expect(asOrg((trx) => trx.updateTable('stock_lot_levels').set({ quantity: 100 }).execute())).rejects.toBeDefined();
  await expect(asOrg((trx) => trx.updateTable('stock_lots').set({ batch_number: 'X' } as never).execute())).rejects.toBeDefined();
});
