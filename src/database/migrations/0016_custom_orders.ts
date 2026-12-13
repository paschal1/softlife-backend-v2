import { Kysely, sql } from 'kysely';
import { BUILT_IN_ROLES } from '../../common/permissions';
import { APP_ROLE, SYSTEM_ROLE } from '../roles';
import { appendOnly, tenantRls } from './helpers';

/**
 * Custom orders: made-to-order work (printing, branding, embroidery). A quote becomes an
 * order; it takes deposits and part-payments, moves through production stages, carries artwork,
 * uses materials from stock, and is handed over once paid.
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
    -- ─── Business choices ────────────────────────────────────────────────────────
    ALTER TABLE organizations
      ADD COLUMN order_deposit_percent integer NOT NULL DEFAULT 50 CHECK (order_deposit_percent BETWEEN 0 AND 100),
      ADD COLUMN production_stages text[] NOT NULL
        DEFAULT ARRAY['Design','Artwork approval','Production','Finishing','Quality check']
        CHECK (cardinality(production_stages) BETWEEN 1 AND 15);

    ALTER TABLE organizations ALTER COLUMN enabled_modules
      SET DEFAULT ARRAY['inventory','customers','credit','deliveries','insights','orders'];
    ALTER TABLE organizations DISABLE TRIGGER organizations_updated_at;
    UPDATE organizations SET enabled_modules = array_append(enabled_modules, 'orders')
     WHERE 'customers' = ANY (enabled_modules) AND NOT ('orders' = ANY (enabled_modules));
    ALTER TABLE organizations ENABLE TRIGGER organizations_updated_at;

    -- ─── Orders ──────────────────────────────────────────────────────────────────
    CREATE TABLE custom_orders (
      id                   uuid PRIMARY KEY,
      organization_id      uuid NOT NULL REFERENCES organizations(id),
      number               integer NOT NULL,
      customer_id          uuid NOT NULL,
      location_id          uuid NOT NULL,
      status               text NOT NULL CHECK (status IN ('quote','confirmed','in_production','ready','delivered','cancelled')),
      title                text,
      note                 text,
      due_date             date,
      valid_until          date,
      delivery_method      text NOT NULL DEFAULT 'pickup' CHECK (delivery_method IN ('pickup','delivery')),
      delivery_address     text,
      subtotal_kobo        bigint NOT NULL CHECK (subtotal_kobo >= 0),
      discount_kobo        bigint NOT NULL DEFAULT 0 CHECK (discount_kobo >= 0),
      tax_kobo             bigint NOT NULL DEFAULT 0 CHECK (tax_kobo >= 0),
      tax_included_kobo    bigint NOT NULL DEFAULT 0 CHECK (tax_included_kobo >= 0),
      total_kobo           bigint NOT NULL CHECK (total_kobo >= 0),
      deposit_required_kobo bigint NOT NULL DEFAULT 0 CHECK (deposit_required_kobo >= 0),
      paid_kobo            bigint NOT NULL DEFAULT 0,  -- maintained by trigger from the payments ledger
      created_by           uuid NOT NULL,
      confirmed_at         timestamptz,
      ready_at             timestamptz,
      delivered_at         timestamptz,
      delivered_by         uuid,
      delivery_note        text,
      cancelled_at         timestamptz,
      cancel_reason        text,
      created_at           timestamptz NOT NULL DEFAULT now(),
      updated_at           timestamptz NOT NULL DEFAULT now(),
      UNIQUE (organization_id, id),
      UNIQUE (organization_id, number),
      CHECK (total_kobo = subtotal_kobo - discount_kobo + tax_kobo),
      CHECK (delivery_method <> 'delivery' OR delivery_address IS NOT NULL OR status = 'quote'),
      ${fk('customer_id', 'customers')},
      ${fk('location_id', 'locations')},
      ${fk('created_by', 'users')},
      ${fk('delivered_by', 'users')}
    );
    CREATE INDEX custom_orders_status_idx   ON custom_orders (organization_id, status, due_date);
    CREATE INDEX custom_orders_customer_idx ON custom_orders (organization_id, customer_id, created_at DESC);
    CREATE TRIGGER custom_orders_updated_at BEFORE UPDATE ON custom_orders FOR EACH ROW EXECUTE FUNCTION set_updated_at();
    REVOKE DELETE ON custom_orders FROM ${APP_ROLE}, ${SYSTEM_ROLE};

    CREATE TABLE custom_order_lines (
      id              uuid PRIMARY KEY,
      organization_id uuid NOT NULL REFERENCES organizations(id),
      order_id        uuid NOT NULL,
      line_no         integer NOT NULL,
      product_id      uuid,
      description     text NOT NULL CHECK (length(trim(description)) > 0),
      quantity        integer NOT NULL CHECK (quantity > 0),
      unit_price_kobo bigint NOT NULL CHECK (unit_price_kobo >= 0),
      discount_kobo   bigint NOT NULL DEFAULT 0 CHECK (discount_kobo >= 0),
      line_total_kobo bigint NOT NULL CHECK (line_total_kobo >= 0),
      breakdown       jsonb NOT NULL DEFAULT '[]'::jsonb,   -- [{ "label": "M", "quantity": 25 }, ...]
      customisation   text,                                  -- logo, text, placement, colours
      UNIQUE (organization_id, order_id, line_no),
      CHECK (line_total_kobo = quantity * unit_price_kobo - discount_kobo),
      ${fk('order_id', 'custom_orders')},
      ${fk('product_id', 'products')}
    );

    -- What was quoted is fixed once the customer has accepted it.
    CREATE FUNCTION custom_order_lines_frozen() RETURNS trigger
      LANGUAGE plpgsql
      AS $$ DECLARE oid uuid; st text; BEGIN
        oid := COALESCE(NEW.order_id, OLD.order_id);
        SELECT status INTO st FROM custom_orders WHERE id = oid;
        IF st IS DISTINCT FROM 'quote' THEN
          RAISE EXCEPTION 'the lines of an accepted order cannot change' USING ERRCODE = 'check_violation';
        END IF;
        RETURN COALESCE(NEW, OLD);
      END $$;
    CREATE TRIGGER custom_order_lines_frozen BEFORE INSERT OR UPDATE OR DELETE ON custom_order_lines
      FOR EACH ROW EXECUTE FUNCTION custom_order_lines_frozen();

    -- ─── Payments: an append-only ledger; the order's paid amount follows it ─────
    CREATE TABLE custom_order_payments (
      id              uuid PRIMARY KEY,
      organization_id uuid NOT NULL REFERENCES organizations(id),
      order_id        uuid NOT NULL,
      type            text NOT NULL CHECK (type IN ('payment','refund')),
      amount_kobo     bigint NOT NULL CHECK (amount_kobo > 0),
      method          text NOT NULL CHECK (method IN ('cash','transfer','card','mobile_money','wallet')),
      reference       text,
      note            text,
      created_by      uuid,
      occurred_at     timestamptz NOT NULL DEFAULT now(),
      ${fk('order_id', 'custom_orders')},
      ${fk('created_by', 'users')}
    );
    CREATE INDEX custom_order_payments_order_idx ON custom_order_payments (organization_id, order_id, occurred_at);

    CREATE FUNCTION custom_order_payment_apply() RETURNS trigger
      LANGUAGE plpgsql
      SECURITY DEFINER
      SET search_path = public
      AS $$ BEGIN
        UPDATE custom_orders
           SET paid_kobo = paid_kobo + CASE WHEN NEW.type = 'payment' THEN NEW.amount_kobo ELSE -NEW.amount_kobo END
         WHERE organization_id = NEW.organization_id AND id = NEW.order_id;
        RETURN NEW;
      END $$;
    CREATE TRIGGER custom_order_payment_apply AFTER INSERT ON custom_order_payments
      FOR EACH ROW EXECUTE FUNCTION custom_order_payment_apply();

    -- paid_kobo changes only through the payments trigger (nested trigger depth), never by hand.
    -- Money can't go below nothing (more refunded than paid).
    CREATE FUNCTION custom_orders_guard() RETURNS trigger
      LANGUAGE plpgsql
      AS $$ BEGIN
        IF NEW.paid_kobo <> OLD.paid_kobo AND pg_trigger_depth() < 2 THEN
          RAISE EXCEPTION 'paid_kobo is maintained from the payments ledger' USING ERRCODE = 'check_violation';
        END IF;
        IF NEW.paid_kobo < 0 THEN
          RAISE EXCEPTION 'more was refunded than was paid' USING ERRCODE = 'check_violation';
        END IF;
        IF OLD.status IN ('delivered','cancelled') AND NEW.status <> OLD.status THEN
          RAISE EXCEPTION 'a % order cannot change status', OLD.status USING ERRCODE = 'check_violation';
        END IF;
        IF OLD.status <> 'quote' AND (NEW.total_kobo <> OLD.total_kobo OR NEW.customer_id <> OLD.customer_id) THEN
          RAISE EXCEPTION 'an accepted order''s price and customer are fixed' USING ERRCODE = 'check_violation';
        END IF;
        RETURN NEW;
      END $$;
    CREATE TRIGGER custom_orders_guard BEFORE UPDATE ON custom_orders FOR EACH ROW EXECUTE FUNCTION custom_orders_guard();

    -- ─── Production stages ───────────────────────────────────────────────────────
    CREATE TABLE custom_order_stages (
      id              uuid PRIMARY KEY,
      organization_id uuid NOT NULL REFERENCES organizations(id),
      order_id        uuid NOT NULL,
      position        integer NOT NULL,
      name            text NOT NULL,
      status          text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','in_progress','done','skipped')),
      assigned_to     uuid,
      due_date        date,
      note            text,
      started_at      timestamptz,
      completed_at    timestamptz,
      UNIQUE (organization_id, order_id, position),
      ${fk('order_id', 'custom_orders')},
      ${fk('assigned_to', 'users')}
    );

    -- ─── Artwork and proofs ──────────────────────────────────────────────────────
    CREATE TABLE custom_order_files (
      id              uuid PRIMARY KEY,
      organization_id uuid NOT NULL REFERENCES organizations(id),
      order_id        uuid NOT NULL,
      kind            text NOT NULL CHECK (kind IN ('artwork','proof','reference','other')),
      filename        text NOT NULL,
      storage_key     text NOT NULL,
      content_type    text NOT NULL,
      size_bytes      integer NOT NULL CHECK (size_bytes > 0),
      uploaded_by     uuid NOT NULL,
      approved_at     timestamptz,
      approved_by     uuid,
      approval_note   text,
      created_at      timestamptz NOT NULL DEFAULT now(),
      ${fk('order_id', 'custom_orders')},
      ${fk('uploaded_by', 'users')},
      ${fk('approved_by', 'users')}
    );

    -- ─── Materials used on a job (stock leaves through the ledger) ───────────────
    CREATE TABLE custom_order_materials (
      id              uuid PRIMARY KEY,
      organization_id uuid NOT NULL REFERENCES organizations(id),
      order_id        uuid NOT NULL,
      product_id      uuid NOT NULL,
      quantity        integer NOT NULL CHECK (quantity > 0),  -- base units
      cost_kobo       bigint NOT NULL CHECK (cost_kobo >= 0),
      stock_batch_id  uuid NOT NULL,
      created_by      uuid NOT NULL,
      created_at      timestamptz NOT NULL DEFAULT now(),
      ${fk('order_id', 'custom_orders')},
      ${fk('product_id', 'products')},
      ${fk('created_by', 'users')}
    );
    CREATE INDEX custom_order_materials_order_idx ON custom_order_materials (organization_id, order_id);

    ALTER TABLE stock_movements DROP CONSTRAINT stock_movements_type_check;
    ALTER TABLE stock_movements ADD CONSTRAINT stock_movements_type_check CHECK (type IN (
      'opening','purchase','sale','sale_reversal','wastage','correction','stock_count',
      'transfer_out','transfer_in','delivery_return','condition_change','supplier_return','job_use'));
    ALTER TABLE stock_movements ADD CONSTRAINT stock_movements_job_use_out CHECK (type <> 'job_use' OR quantity_delta < 0);

    -- ─── Roles: today's built-ins, plus the new permissions for existing managers ─
    CREATE OR REPLACE FUNCTION seed_builtin_roles(org_id uuid) RETURNS void
      LANGUAGE plpgsql
      AS $$ BEGIN
        INSERT INTO roles (id, organization_id, name, kind, permissions) VALUES
        ${seeds}
        ON CONFLICT DO NOTHING;
      END $$;
    UPDATE roles SET permissions = permissions || ARRAY['orders.manage','orders.produce']::text[]
     WHERE kind = 'manager' AND NOT ('orders.manage' = ANY (permissions));

    ${tenantRls('custom_orders')}
    ${tenantRls('custom_order_lines')}
    ${tenantRls('custom_order_payments')}
    ${tenantRls('custom_order_stages')}
    ${tenantRls('custom_order_files')}
    ${tenantRls('custom_order_materials')}
    ${appendOnly('custom_order_payments')}
    ${appendOnly('custom_order_materials')}
  `,
    )
    .execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql
    .raw(
      `
    UPDATE roles SET permissions = array_remove(array_remove(permissions, 'orders.manage'), 'orders.produce') WHERE kind = 'manager';
    ALTER TABLE stock_movements DROP CONSTRAINT stock_movements_job_use_out;
    ALTER TABLE stock_movements DROP CONSTRAINT stock_movements_type_check;
    ALTER TABLE stock_movements ADD CONSTRAINT stock_movements_type_check CHECK (type IN (
      'opening','purchase','sale','sale_reversal','wastage','correction','stock_count',
      'transfer_out','transfer_in','delivery_return','condition_change','supplier_return'));
    DROP TABLE IF EXISTS custom_order_materials, custom_order_files, custom_order_stages,
      custom_order_payments, custom_order_lines, custom_orders;
    DROP FUNCTION IF EXISTS custom_orders_guard();
    DROP FUNCTION IF EXISTS custom_order_payment_apply();
    DROP FUNCTION IF EXISTS custom_order_lines_frozen();
    UPDATE organizations SET enabled_modules = array_remove(enabled_modules, 'orders');
    ALTER TABLE organizations DROP COLUMN IF EXISTS order_deposit_percent, DROP COLUMN IF EXISTS production_stages;
  `,
    )
    .execute(db);
}
