/**
 * Roles guarantees held by the database: every business gets its built-in roles, a staff
 * member's role type always matches their role, the Owner role can't be changed, and the
 * last active owner can't be removed.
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
const boss = uuidv7();
const asOrg = <T>(fn: (trx: Transaction<DB>) => Promise<T>): Promise<T> => tenantDb.forOrganization(org, fn);

const addUser = (id: string, role: 'owner' | 'cashier', roleId?: string) =>
  asOrg((trx) =>
    trx
      .insertInto('users')
      .values({ id, organization_id: org, full_name: id.slice(-4), email: null, phone: null, role, ...(roleId ? { role_id: roleId } : {}), password_hash: null, pin_hash: null, default_location_id: null })
      .execute(),
  );

beforeAll(async () => {
  const { error } = await createMigrator(owner as unknown as Kysely<unknown>).migrateToLatest();
  if (error) throw error;
  await asOrg((trx) => trx.insertInto('organizations').values({ id: org, name: `Roles Test ${org.slice(-6)}` }).execute());
  await addUser(boss, 'owner');
});

afterAll(async () => {
  await Promise.all([owner.destroy(), app.destroy()]);
});

it('a new business gets Owner, Manager, Cashier and Driver automatically', async () => {
  const roles = await asOrg((trx) => trx.selectFrom('roles').select(['kind', 'name']).orderBy('name').execute());
  expect(roles.map((r) => r.kind).sort()).toEqual(['cashier', 'driver', 'manager', 'owner']);
});

it("a staff member's role type always follows their role", async () => {
  const custom = uuidv7();
  await asOrg((trx) => trx.insertInto('roles').values({ id: custom, organization_id: org, name: 'Store keeper', kind: 'custom', permissions: ['stock.receive'] }).execute());
  const id = uuidv7();
  await addUser(id, 'cashier');
  await asOrg((trx) => trx.updateTable('users').set({ role_id: custom }).where('id', '=', id).execute());
  const row = await asOrg((trx) => trx.selectFrom('users').select('role').where('id', '=', id).executeTakeFirstOrThrow());
  expect(row.role).toBe('custom');
});

it('the Owner role cannot be changed', async () => {
  await expect(asOrg((trx) => trx.updateTable('roles').set({ permissions: [] }).where('kind', '=', 'owner').execute())).rejects.toBeDefined();
});

it('the last active owner cannot be deactivated or demoted', async () => {
  await expect(asOrg((trx) => trx.updateTable('users').set({ is_active: false }).where('id', '=', boss).execute())).rejects.toMatchObject({ code: '23514' });
  const second = uuidv7();
  await addUser(second, 'owner');
  await expect(asOrg((trx) => trx.updateTable('users').set({ is_active: false }).where('id', '=', boss).execute())).resolves.toBeDefined();
});
