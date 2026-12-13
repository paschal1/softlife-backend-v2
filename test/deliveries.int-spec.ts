/**
 * Delivery records the database protects: delivered and cancelled are final, a delivery can't
 * be marked delivered unless what was due was collected, and money collected at the door can
 * only ever be marked as handed in, once.
 */
import { Kysely, PostgresDialect, sql, type Transaction } from 'kysely';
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
const asOrg = <T>(fn: (trx: Transaction<DB>) => Promise<T>): Promise<T> => tenantDb.forOrganization(org, fn);

const org = uuidv7();
const loc = uuidv7();
const cashier = uuidv7();
const driver = uuidv7();
const register = uuidv7();
const session = uuidv7();
let saleNumber = 1;

/** A pay-on-delivery sale and its queued delivery. */
async function deliverySale(cod: number): Promise<string> {
  const saleId = uuidv7();
  const deliveryId = uuidv7();
  await asOrg(async (trx) => {
    await trx
      .insertInto('sales')
      .values({
        id: saleId, organization_id: org, number: saleNumber++, location_id: loc, register_id: register, register_session_id: session,
        cashier_id: cashier, customer_id: null, order_type: 'delivery', fulfilment: 'delivery', subtotal_kobo: cod, total_kobo: cod,
        paid_kobo: 0, cod_kobo: cod, delivery_address: '5 Olu Obasanjo Rd', delivery_date: '2026-10-01', delivery_driver_id: null,
        note: null, approved_by: null, approval_reasons: null, occurred_at: new Date(),
      })
      .execute();
    await trx
      .insertInto('deliveries')
      .values({
        id: deliveryId, organization_id: org, sale_id: saleId, location_id: loc, customer_id: null, fulfilment: 'delivery',
        address: '5 Olu Obasanjo Rd', scheduled_date: '2026-10-01', driver_id: driver, status: 'assigned', confirmation_code: '0482', cod_kobo: cod,
      })
      .execute();
  });
  return deliveryId;
}

const markDelivered = (id: string, collected: number) =>
  asOrg((trx) =>
    trx
      .updateTable('deliveries')
      .set({ status: 'delivered', delivered_at: sql`now()`, delivered_by: driver, proof_method: 'code', collected_kobo: collected })
      .where('id', '=', id)
      .execute(),
  );

const collect = (deliveryId: string, amount: number) =>
  asOrg((trx) =>
    trx
      .insertInto('delivery_collections')
      .values({ id: uuidv7(), organization_id: org, delivery_id: deliveryId, method: 'cash', amount_kobo: amount, reference: null, collected_by: driver })
      .returning('id')
      .executeTakeFirstOrThrow(),
  ).then((r) => r.id);

beforeAll(async () => {
  const { error } = await createMigrator(owner as unknown as Kysely<unknown>).migrateToLatest();
  if (error) throw error;
  await asOrg(async (trx) => {
    await trx.insertInto('organizations').values({ id: org, name: `Delivery Test ${org.slice(-6)}` }).execute();
    await trx.insertInto('locations').values({ id: loc, organization_id: org, name: 'Factory', address: null, phone: null }).execute();
    for (const [id, name, role] of [[cashier, 'Tolu', 'cashier'], [driver, 'Emeka', 'driver']] as const) {
      await trx
        .insertInto('users')
        .values({ id, organization_id: org, full_name: name, email: null, phone: null, role, password_hash: null, pin_hash: null, default_location_id: loc })
        .execute();
    }
    await trx.insertInto('registers').values({ id: register, organization_id: org, location_id: loc, name: 'Till 1' }).execute();
    await trx
      .insertInto('register_sessions')
      .values({ id: session, organization_id: org, register_id: register, location_id: loc, user_id: cashier, opening_float_kobo: 0 })
      .execute();
  });
});

afterAll(async () => {
  await Promise.all([owner.destroy(), app.destroy()]);
});

describe('pay on delivery', () => {
  it('a sale may leave part of its total to be collected on delivery, but only delivery orders', async () => {
    await expect(deliverySale(450_000)).resolves.toBeDefined();
    await expect(
      asOrg((trx) =>
        trx
          .insertInto('sales')
          .values({
            id: uuidv7(), organization_id: org, number: saleNumber++, location_id: loc, register_id: register, register_session_id: session,
            cashier_id: cashier, customer_id: null, order_type: 'walk_in', subtotal_kobo: 100, total_kobo: 100, paid_kobo: 0, cod_kobo: 100,
            delivery_address: null, delivery_date: null, delivery_driver_id: null, note: null, approved_by: null, approval_reasons: null, occurred_at: new Date(),
          })
          .execute(),
      ),
    ).rejects.toMatchObject({ code: '23514' });
  });
});

describe('confirming a delivery', () => {
  it('cannot be marked delivered without collecting what was due', async () => {
    const id = await deliverySale(300_000);
    await expect(markDelivered(id, 0)).rejects.toMatchObject({ code: '23514' });
  });

  it('once delivered, it is final', async () => {
    const id = await deliverySale(300_000);
    await collect(id, 300_000);
    await markDelivered(id, 300_000);
    await expect(asOrg((trx) => trx.updateTable('deliveries').set({ status: 'failed', failure_reason: 'x' }).where('id', '=', id).execute())).rejects.toBeDefined();
  });

  it('the delivery code and amount due cannot be changed', async () => {
    const id = await deliverySale(100_000);
    await expect(asOrg((trx) => trx.updateTable('deliveries').set({ confirmation_code: '1111' }).where('id', '=', id).execute())).rejects.toBeDefined();
  });
});

describe('driver cash', () => {
  it('a collection can be marked as handed in once, and nothing else about it changes', async () => {
    const id = await deliverySale(200_000);
    const collectionId = await collect(id, 200_000);
    const remittanceId = uuidv7();
    await asOrg((trx) =>
      trx
        .insertInto('delivery_remittances')
        .values({ id: remittanceId, organization_id: org, driver_id: driver, expected_kobo: 200_000, counted_kobo: 190_000, variance_kobo: -10_000, register_session_id: session, received_by: cashier, note: null })
        .execute(),
    );
    await expect(
      asOrg((trx) => trx.updateTable('delivery_collections').set({ amount_kobo: 1 }).where('id', '=', collectionId).execute()),
    ).rejects.toBeDefined();
    await asOrg((trx) => trx.updateTable('delivery_collections').set({ remittance_id: remittanceId }).where('id', '=', collectionId).execute());
    await expect(
      asOrg((trx) => trx.updateTable('delivery_collections').set({ remittance_id: null }).where('id', '=', collectionId).execute()),
    ).rejects.toBeDefined();
  });

  it('a remittance records its variance honestly', async () => {
    await expect(
      asOrg((trx) =>
        trx
          .insertInto('delivery_remittances')
          .values({ id: uuidv7(), organization_id: org, driver_id: driver, expected_kobo: 100_000, counted_kobo: 90_000, variance_kobo: 0, register_session_id: session, received_by: cashier, note: null })
          .execute(),
      ),
    ).rejects.toMatchObject({ code: '23514' });
  });
});
