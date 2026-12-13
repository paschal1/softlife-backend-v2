import { Kysely, sql } from 'kysely';
import { APP_ROLE, SYSTEM_ROLE } from '../roles';
import { BUILT_IN_ROLES } from '../../common/permissions';
import { appendOnly, tenantRls } from './helpers';

/**
 * Inventory phase 2: suppliers and what is owed to them, purchase orders, goods receipts,
 * stock counts and transfers in transit. Each is a document with a status; stock moves only
 * when a document is posted, which is what lets work wait in the approval queue.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  const pgArray = (items: readonly string[]) => (items.length ? `ARRAY[${items.map((p) => `'${p}'`).join(',')}]::text[]` : `'{}'::text[]`);
  const seeds = (Object.entries(BUILT_IN_ROLES) as [string, { name: string; permissions: readonly string[] }][])
    .map(([kind, r]) => `(gen_random_uuid(), org_id, '${r.name}', '${kind}', ${pgArray(r.permissions)})`)
    .join(',\n        ');
  const fk = (col: string, table: string) => `FOREIGN KEY (organization_id, ${col}) REFERENCES ${table} (organization_id, id)`;
  await sql
    .raw(
      `
    -- ─── Suppliers ───────────────────────────────────────────────────────────────
    CREATE TABLE suppliers (
      id                 uuid PRIMARY KEY,
      organization_id    uuid NOT NULL REFERENCES organizations(id),
      name               text NOT NULL CHECK (length(trim(name)) > 0),
      contact_name       text,
      phone              text,
      email              text,
      address            text,
      bank_name          text,
      account_name       text,
      account_number     text,
      payment_terms_days integer CHECK (payment_terms_days BETWEEN 0 AND 365),
      notes              text,
      is_active          boolean NOT NULL DEFAULT true,
      created_at         timestamptz NOT NULL DEFAULT now(),
      updated_at         timestamptz NOT NULL DEFAULT now(),
      UNIQUE (organization_id, id)
    );
    CREATE UNIQUE INDEX suppliers_org_name_uidx ON suppliers (organization_id, lower(name));
    CREATE TRIGGER suppliers_updated_at BEFORE UPDATE ON suppliers FOR EACH ROW EXECUTE FUNCTION set_updated_at();
    REVOKE DELETE ON suppliers FROM ${APP_ROLE}, ${SYSTEM_ROLE};

    -- What each supplier sells us, and what we last paid (per base unit).
    CREATE TABLE supplier_products (
      organization_id uuid NOT NULL REFERENCES organizations(id),
      supplier_id     uuid NOT NULL,
      product_id      uuid NOT NULL,
      supplier_code   text,
      last_unit_cost  numeric(24,6),
      last_received_at timestamptz,
      PRIMARY KEY (organization_id, supplier_id, product_id),
      ${fk('supplier_id', 'suppliers')},
      ${fk('product_id', 'products')}
    );

    -- What is owed to each supplier: bills raise it, payments and return credits lower it.
    CREATE TABLE supplier_transactions (
      id              uuid PRIMARY KEY,
      organization_id uuid NOT NULL REFERENCES organizations(id),
      supplier_id     uuid NOT NULL,
      type            text NOT NULL CHECK (type IN ('bill','payment','credit')),
      amount_kobo     bigint NOT NULL CHECK (amount_kobo > 0),
      due_date        date,
      method          text CHECK (method IN ('cash','transfer','card','cheque','other')),
      reference       text,
      reference_type  text,
      reference_id    uuid,
      note            text,
      created_by      uuid,
      occurred_at     timestamptz NOT NULL DEFAULT now(),
      created_at      timestamptz NOT NULL DEFAULT now(),
      ${fk('supplier_id', 'suppliers')},
      ${fk('created_by', 'users')},
      CHECK (type <> 'payment' OR method IS NOT NULL),
      CHECK (type = 'bill' OR due_date IS NULL)
    );
    CREATE INDEX supplier_transactions_supplier_idx ON supplier_transactions (organization_id, supplier_id, occurred_at);

    -- ─── Purchase orders ─────────────────────────────────────────────────────────
    CREATE TABLE purchase_orders (
      id              uuid PRIMARY KEY,
      organization_id uuid NOT NULL REFERENCES organizations(id),
      number          integer NOT NULL,
      supplier_id     uuid NOT NULL,
      location_id     uuid NOT NULL,
      status          text NOT NULL CHECK (status IN ('draft','pending_approval','approved','rejected','sent','partially_received','received','closed_short','cancelled')),
      expected_date   date,
      note            text,
      created_by      uuid NOT NULL,
      submitted_at    timestamptz,
      decided_by      uuid,
      decided_at      timestamptz,
      decision_note   text,
      sent_at         timestamptz,
      closed_at       timestamptz,
      created_at      timestamptz NOT NULL DEFAULT now(),
      updated_at      timestamptz NOT NULL DEFAULT now(),
      UNIQUE (organization_id, id),
      UNIQUE (organization_id, number),
      ${fk('supplier_id', 'suppliers')},
      ${fk('location_id', 'locations')},
      ${fk('created_by', 'users')},
      ${fk('decided_by', 'users')}
    );
    CREATE INDEX purchase_orders_status_idx ON purchase_orders (organization_id, status, created_at DESC);
    CREATE TRIGGER purchase_orders_updated_at BEFORE UPDATE ON purchase_orders FOR EACH ROW EXECUTE FUNCTION set_updated_at();
    REVOKE DELETE ON purchase_orders FROM ${APP_ROLE}, ${SYSTEM_ROLE};

    CREATE TABLE purchase_order_lines (
      id                uuid PRIMARY KEY,
      organization_id   uuid NOT NULL REFERENCES organizations(id),
      purchase_order_id uuid NOT NULL,
      line_no           integer NOT NULL,
      product_id        uuid NOT NULL,
      product_unit_id   uuid,
      unit_name         text NOT NULL,
      unit_factor       integer NOT NULL CHECK (unit_factor >= 1),
      quantity          integer NOT NULL CHECK (quantity > 0),          -- in unit_name
      unit_price_kobo   bigint NOT NULL CHECK (unit_price_kobo >= 0),  -- per unit_name
      received_quantity integer NOT NULL DEFAULT 0 CHECK (received_quantity >= 0),
      UNIQUE (organization_id, id),
      UNIQUE (organization_id, purchase_order_id, line_no),
      ${fk('purchase_order_id', 'purchase_orders')},
      ${fk('product_id', 'products')},
      ${fk('product_unit_id', 'product_units')}
    );

    -- ─── Goods receipts ──────────────────────────────────────────────────────────
    CREATE TABLE goods_receipts (
      id                uuid PRIMARY KEY,           -- also the stock ledger batch id once posted
      organization_id   uuid NOT NULL REFERENCES organizations(id),
      number            integer NOT NULL,
      location_id       uuid NOT NULL,
      supplier_id       uuid,
      supplier_name     text,
      purchase_order_id uuid,
      invoice_number    text,
      invoice_total_kobo bigint CHECK (invoice_total_kobo >= 0),
      opening           boolean NOT NULL DEFAULT false,
      status            text NOT NULL CHECK (status IN ('pending_approval','posted','rejected')),
      note              text,
      submitted_by      uuid NOT NULL,
      decided_by        uuid,
      decided_at        timestamptz,
      decision_note     text,
      created_at        timestamptz NOT NULL DEFAULT now(),
      UNIQUE (organization_id, id),
      UNIQUE (organization_id, number),
      ${fk('location_id', 'locations')},
      ${fk('supplier_id', 'suppliers')},
      ${fk('purchase_order_id', 'purchase_orders')},
      ${fk('submitted_by', 'users')},
      ${fk('decided_by', 'users')}
    );
    CREATE INDEX goods_receipts_status_idx ON goods_receipts (organization_id, status, created_at DESC);
    REVOKE DELETE ON goods_receipts FROM ${APP_ROLE}, ${SYSTEM_ROLE};

    CREATE TABLE goods_receipt_lines (
      id                uuid PRIMARY KEY,
      organization_id   uuid NOT NULL REFERENCES organizations(id),
      goods_receipt_id  uuid NOT NULL,
      line_no           integer NOT NULL,
      product_id        uuid NOT NULL,
      product_unit_id   uuid,
      unit_name         text NOT NULL,
      unit_factor       integer NOT NULL CHECK (unit_factor >= 1),
      quantity          integer NOT NULL CHECK (quantity >= 0),         -- good units received, in unit_name
      damaged_quantity  integer NOT NULL DEFAULT 0 CHECK (damaged_quantity >= 0),
      CHECK (quantity + damaged_quantity > 0),
      unit_cost_kobo    bigint CHECK (unit_cost_kobo >= 0),             -- per unit_name
      batch_number      text,
      expiry_date       date,
      purchase_order_line_id uuid,
      UNIQUE (organization_id, goods_receipt_id, line_no),
      ${fk('goods_receipt_id', 'goods_receipts')},
      ${fk('product_id', 'products')},
      ${fk('product_unit_id', 'product_units')},
      ${fk('purchase_order_line_id', 'purchase_order_lines')}
    );

    -- ─── Stock counts ────────────────────────────────────────────────────────────
    CREATE TABLE stock_counts (
      id              uuid PRIMARY KEY,
      organization_id uuid NOT NULL REFERENCES organizations(id),
      number          integer NOT NULL,
      location_id     uuid NOT NULL,
      scope           text NOT NULL CHECK (scope IN ('all','categories','products')),
      categories      text[] NOT NULL DEFAULT '{}',
      blind           boolean NOT NULL DEFAULT true,
      status          text NOT NULL CHECK (status IN ('counting','pending_approval','posted','rejected','cancelled')),
      note            text,
      started_by      uuid NOT NULL,
      started_at      timestamptz NOT NULL DEFAULT now(),
      submitted_at    timestamptz,
      decided_by      uuid,
      decided_at      timestamptz,
      decision_note   text,
      UNIQUE (organization_id, id),
      UNIQUE (organization_id, number),
      ${fk('location_id', 'locations')},
      ${fk('started_by', 'users')},
      ${fk('decided_by', 'users')}
    );
    CREATE INDEX stock_counts_status_idx ON stock_counts (organization_id, status, started_at DESC);
    REVOKE DELETE ON stock_counts FROM ${APP_ROLE}, ${SYSTEM_ROLE};

    CREATE TABLE stock_count_lines (
      organization_id uuid NOT NULL REFERENCES organizations(id),
      stock_count_id  uuid NOT NULL,
      product_id      uuid NOT NULL,
      expected_at_start integer NOT NULL,
      counted         integer CHECK (counted >= 0),
      counted_by      uuid,
      counted_at      timestamptz,
      reason          text,
      PRIMARY KEY (organization_id, stock_count_id, product_id),
      ${fk('stock_count_id', 'stock_counts')},
      ${fk('product_id', 'products')},
      ${fk('counted_by', 'users')}
    );

    -- ─── Transfers in transit ────────────────────────────────────────────────────
    CREATE TABLE stock_transfers (
      id               uuid PRIMARY KEY,
      organization_id  uuid NOT NULL REFERENCES organizations(id),
      number           integer NOT NULL,
      from_location_id uuid NOT NULL,
      to_location_id   uuid NOT NULL CHECK (to_location_id <> from_location_id),
      status           text NOT NULL CHECK (status IN ('pending_approval','in_transit','received','rejected','cancelled')),
      has_differences  boolean NOT NULL DEFAULT false,
      note             text,
      created_by       uuid NOT NULL,
      decided_by       uuid,
      decided_at       timestamptz,
      decision_note    text,
      sent_at          timestamptz,
      received_by      uuid,
      received_at      timestamptz,
      created_at       timestamptz NOT NULL DEFAULT now(),
      UNIQUE (organization_id, id),
      UNIQUE (organization_id, number),
      ${fk('from_location_id', 'locations')},
      ${fk('to_location_id', 'locations')},
      ${fk('created_by', 'users')},
      ${fk('decided_by', 'users')},
      ${fk('received_by', 'users')}
    );
    CREATE INDEX stock_transfers_status_idx ON stock_transfers (organization_id, status, created_at DESC);
    REVOKE DELETE ON stock_transfers FROM ${APP_ROLE}, ${SYSTEM_ROLE};

    -- Requested lines before sending; once sent, one line per batch that left, with its details.
    CREATE TABLE stock_transfer_lines (
      id                uuid PRIMARY KEY,
      organization_id   uuid NOT NULL REFERENCES organizations(id),
      stock_transfer_id uuid NOT NULL,
      product_id        uuid NOT NULL,
      requested_lot_id  uuid,
      source_lot_id     uuid,
      batch_number      text,
      expiry_date       date,
      unit_cost         numeric(24,6),
      quantity          integer NOT NULL CHECK (quantity > 0),      -- base units requested / sent
      quantity_received integer CHECK (quantity_received >= 0),
      difference_reason text,
      ${fk('stock_transfer_id', 'stock_transfers')},
      ${fk('product_id', 'products')},
      CHECK (quantity_received IS NULL OR quantity_received <= quantity)
    );

    -- ─── Ledger: stock returned to a supplier ────────────────────────────────────
    ALTER TABLE stock_movements DROP CONSTRAINT stock_movements_type_check;
    ALTER TABLE stock_movements ADD CONSTRAINT stock_movements_type_check CHECK (type IN (
      'opening','purchase','sale','sale_reversal','wastage','correction','stock_count',
      'transfer_out','transfer_in','delivery_return','condition_change','supplier_return'));
    ALTER TABLE stock_movements ADD CONSTRAINT stock_movements_supplier_return_out CHECK (type <> 'supplier_return' OR quantity_delta < 0);

    -- New businesses get today's built-in roles.
    CREATE OR REPLACE FUNCTION seed_builtin_roles(org_id uuid) RETURNS void
      LANGUAGE plpgsql
      AS $$ BEGIN
        INSERT INTO roles (id, organization_id, name, kind, permissions) VALUES
        ${seeds}
        ON CONFLICT DO NOTHING;
      END $$;

    -- New permissions reach the built-in Manager role (owners can change it in Roles).
    UPDATE roles SET permissions = array_append(permissions, 'suppliers.manage')
     WHERE kind = 'manager' AND NOT ('suppliers.manage' = ANY (permissions));

    ${tenantRls('suppliers')}
    ${tenantRls('supplier_products')}
    ${tenantRls('supplier_transactions')}
    ${tenantRls('purchase_orders')}
    ${tenantRls('purchase_order_lines')}
    ${tenantRls('goods_receipts')}
    ${tenantRls('goods_receipt_lines')}
    ${tenantRls('stock_counts')}
    ${tenantRls('stock_count_lines')}
    ${tenantRls('stock_transfers')}
    ${tenantRls('stock_transfer_lines')}
    ${appendOnly('supplier_transactions')}
  `,
    )
    .execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql
    .raw(
      `
    UPDATE roles SET permissions = array_remove(permissions, 'suppliers.manage') WHERE kind = 'manager';
    ALTER TABLE stock_movements DROP CONSTRAINT stock_movements_supplier_return_out;
    ALTER TABLE stock_movements DROP CONSTRAINT stock_movements_type_check;
    ALTER TABLE stock_movements ADD CONSTRAINT stock_movements_type_check CHECK (type IN (
      'opening','purchase','sale','sale_reversal','wastage','correction','stock_count',
      'transfer_out','transfer_in','delivery_return','condition_change'));
    DROP TABLE IF EXISTS stock_transfer_lines, stock_transfers, stock_count_lines, stock_counts,
      goods_receipt_lines, goods_receipts, purchase_order_lines, purchase_orders,
      supplier_transactions, supplier_products, suppliers;
  `,
    )
    .execute(db);
}
