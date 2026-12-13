import { Kysely, sql } from 'kysely';
import { APP_ROLE, SYSTEM_ROLE } from '../roles';
import { tenantRls } from './helpers';

/**
 * Inventory foundation (Inventory design brief, phase 1): item types, pack sizes, lots
 * (batches with expiry and cost), stock condition, costing method and cost of goods sold.
 *
 * A LOT is a quantity of one product at one branch with one batch number, expiry and unit
 * cost. Every movement may name its lot; the database keeps each lot's quantity per condition
 * (available / damaged / quarantine) in step with the ledger and never lets one go below zero.
 * stock_levels keeps meaning "available here", so existing screens and checks are unchanged.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql
    .raw(
      `
    -- ─── Business choices ────────────────────────────────────────────────────────
    ALTER TABLE organizations
      ADD COLUMN costing_method text NOT NULL DEFAULT 'weighted_average'
        CHECK (costing_method IN ('weighted_average','fifo','lifo')),
      ADD COLUMN default_expiry_warning_days integer NOT NULL DEFAULT 30
        CHECK (default_expiry_warning_days BETWEEN 1 AND 730);

    -- Changing how cost is measured after sales exist would make past profit incomparable.
    CREATE FUNCTION organizations_costing_locked() RETURNS trigger
      LANGUAGE plpgsql
      AS $$ BEGIN
        IF NEW.costing_method <> OLD.costing_method AND EXISTS (SELECT 1 FROM sales WHERE organization_id = NEW.id) THEN
          RAISE EXCEPTION 'costing method cannot change after sales have been recorded' USING ERRCODE = 'check_violation';
        END IF;
        RETURN NEW;
      END $$;
    CREATE TRIGGER organizations_costing_locked BEFORE UPDATE OF costing_method ON organizations
      FOR EACH ROW EXECUTE FUNCTION organizations_costing_locked();

    -- ─── Items ───────────────────────────────────────────────────────────────────
    ALTER TABLE products
      ADD COLUMN item_type text NOT NULL DEFAULT 'resale'
        CHECK (item_type IN ('raw_material','intermediate','finished','resale','returnable','service')),
      ADD COLUMN is_sellable boolean NOT NULL DEFAULT true,
      ADD COLUMN is_purchasable boolean NOT NULL DEFAULT true,
      ADD COLUMN tracks_batches boolean NOT NULL DEFAULT false,
      ADD COLUMN expiry_warning_days integer CHECK (expiry_warning_days BETWEEN 1 AND 730),
      -- Weighted average cost per base unit (fractions of a minor unit are real: ₦10,001 / 2,000 tablets).
      ADD COLUMN average_cost numeric(24,6) NOT NULL DEFAULT 0 CHECK (average_cost >= 0),
      ADD COLUMN purchase_unit_id uuid,
      ADD COLUMN display_unit_id uuid;
    ALTER TABLE products DISABLE TRIGGER products_updated_at;
    UPDATE products SET average_cost = cost_price_kobo;
    ALTER TABLE products ENABLE TRIGGER products_updated_at;

    -- Pack sizes built from the base unit (products.unit): strip = 10 tablets, carton = 20 packs...
    CREATE TABLE product_units (
      id                   uuid PRIMARY KEY,
      organization_id      uuid NOT NULL REFERENCES organizations(id),
      product_id           uuid NOT NULL,
      name                 text NOT NULL CHECK (length(trim(name)) > 0),
      factor               integer NOT NULL CHECK (factor >= 2),  -- base units in one of these
      barcode              text,
      selling_price_kobo   bigint CHECK (selling_price_kobo >= 0), -- null = not sold in this size
      wholesale_price_kobo bigint CHECK (wholesale_price_kobo >= 0),
      is_active            boolean NOT NULL DEFAULT true,
      created_at           timestamptz NOT NULL DEFAULT now(),
      updated_at           timestamptz NOT NULL DEFAULT now(),
      UNIQUE (organization_id, id),
      FOREIGN KEY (organization_id, product_id) REFERENCES products (organization_id, id)
    );
    CREATE UNIQUE INDEX product_units_name_uidx    ON product_units (organization_id, product_id, lower(name));
    CREATE UNIQUE INDEX product_units_barcode_uidx ON product_units (organization_id, barcode) WHERE barcode IS NOT NULL;
    CREATE TRIGGER product_units_updated_at BEFORE UPDATE ON product_units FOR EACH ROW EXECUTE FUNCTION set_updated_at();
    REVOKE DELETE ON product_units FROM ${APP_ROLE}, ${SYSTEM_ROLE};
    ALTER TABLE products ADD FOREIGN KEY (organization_id, purchase_unit_id) REFERENCES product_units (organization_id, id);
    ALTER TABLE products ADD FOREIGN KEY (organization_id, display_unit_id)  REFERENCES product_units (organization_id, id);

    -- ─── Lots ────────────────────────────────────────────────────────────────────
    CREATE TABLE stock_lots (
      id                uuid PRIMARY KEY,
      organization_id   uuid NOT NULL REFERENCES organizations(id),
      product_id        uuid NOT NULL,
      location_id       uuid NOT NULL,
      batch_number      text,
      expiry_date       date,
      unit_cost         numeric(24,6) NOT NULL CHECK (unit_cost >= 0), -- minor units per base unit
      received_quantity integer NOT NULL CHECK (received_quantity > 0),
      source            text NOT NULL CHECK (source IN ('opening','purchase','adjustment','transfer','return','production','legacy')),
      origin_lot_id     uuid,   -- the lot a transfer came from
      supplier_name     text,
      received_at       timestamptz NOT NULL DEFAULT now(),
      expiry_alerted_at timestamptz,
      UNIQUE (organization_id, id),
      FOREIGN KEY (organization_id, product_id)  REFERENCES products (organization_id, id),
      FOREIGN KEY (organization_id, location_id) REFERENCES locations (organization_id, id)
    );
    CREATE INDEX stock_lots_pick_idx   ON stock_lots (organization_id, product_id, location_id, expiry_date, received_at);
    CREATE INDEX stock_lots_expiry_idx ON stock_lots (organization_id, expiry_date) WHERE expiry_date IS NOT NULL;
    CREATE INDEX stock_lots_batch_idx  ON stock_lots (organization_id, batch_number) WHERE batch_number IS NOT NULL;
    REVOKE DELETE, UPDATE ON stock_lots FROM ${APP_ROLE}, ${SYSTEM_ROLE};
    GRANT UPDATE (expiry_alerted_at) ON stock_lots TO ${APP_ROLE}, ${SYSTEM_ROLE};

    -- Quantity per lot per condition: maintained ONLY by the ledger trigger, never below zero.
    CREATE TABLE stock_lot_levels (
      organization_id uuid NOT NULL REFERENCES organizations(id),
      lot_id          uuid NOT NULL,
      condition       text NOT NULL CHECK (condition IN ('available','damaged','quarantine')),
      quantity        integer NOT NULL CHECK (quantity >= 0),
      updated_at      timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (organization_id, lot_id, condition),
      FOREIGN KEY (organization_id, lot_id) REFERENCES stock_lots (organization_id, id)
    );
    REVOKE INSERT, UPDATE, DELETE ON stock_lot_levels FROM ${APP_ROLE}, ${SYSTEM_ROLE};

    -- ─── Movements carry lot, condition and cost ─────────────────────────────────
    ALTER TABLE stock_movements
      ADD COLUMN lot_id    uuid,
      ADD COLUMN condition text NOT NULL DEFAULT 'available' CHECK (condition IN ('available','damaged','quarantine')),
      ADD COLUMN cost_kobo bigint CHECK (cost_kobo >= 0); -- total cost of this movement
    ALTER TABLE stock_movements ADD FOREIGN KEY (organization_id, lot_id) REFERENCES stock_lots (organization_id, id);
    ALTER TABLE stock_movements DROP CONSTRAINT stock_movements_type_check;
    ALTER TABLE stock_movements ADD CONSTRAINT stock_movements_type_check CHECK (type IN (
      'opening','purchase','sale','sale_reversal','wastage','correction','stock_count',
      'transfer_out','transfer_in','delivery_return','condition_change'));
    ALTER TABLE stock_movements ADD CONSTRAINT stock_movements_condition_change_has_lot
      CHECK (type <> 'condition_change' OR lot_id IS NOT NULL);
    DROP INDEX stock_movements_batch_uidx;
    CREATE UNIQUE INDEX stock_movements_batch_uidx ON stock_movements
      (organization_id, batch_id, product_id, location_id, type, condition, coalesce(lot_id, '00000000-0000-0000-0000-000000000000'::uuid));
    CREATE INDEX stock_movements_lot_idx ON stock_movements (organization_id, lot_id) WHERE lot_id IS NOT NULL;
    CREATE INDEX stock_movements_ref_idx ON stock_movements (organization_id, reference_type, reference_id);

    CREATE OR REPLACE FUNCTION apply_stock_movement() RETURNS trigger
      LANGUAGE plpgsql
      SECURITY DEFINER
      SET search_path = public
      AS $$ BEGIN
        -- stock_levels = available stock at the branch (what screens and the till use).
        IF NEW.condition = 'available' THEN
          INSERT INTO stock_levels (organization_id, location_id, product_id, quantity, updated_at)
          VALUES (NEW.organization_id, NEW.location_id, NEW.product_id, NEW.quantity_delta, now())
          ON CONFLICT (organization_id, location_id, product_id)
          DO UPDATE SET quantity = stock_levels.quantity + EXCLUDED.quantity, updated_at = now();
        END IF;
        IF NEW.lot_id IS NOT NULL THEN
          INSERT INTO stock_lot_levels (organization_id, lot_id, condition, quantity, updated_at)
          VALUES (NEW.organization_id, NEW.lot_id, NEW.condition, NEW.quantity_delta, now())
          ON CONFLICT (organization_id, lot_id, condition)
          DO UPDATE SET quantity = stock_lot_levels.quantity + EXCLUDED.quantity, updated_at = now();
        END IF;
        RETURN NEW;
      END $$;

    -- Existing stock becomes one starting lot per product per branch, at its current cost.
    WITH legacy AS (
      INSERT INTO stock_lots (id, organization_id, product_id, location_id, unit_cost, received_quantity, source, received_at)
      SELECT gen_random_uuid(), l.organization_id, l.product_id, l.location_id, p.cost_price_kobo, l.quantity, 'legacy', now()
        FROM stock_levels l JOIN products p ON p.id = l.product_id
       WHERE l.quantity > 0
      RETURNING id, organization_id, received_quantity
    )
    INSERT INTO stock_lot_levels (organization_id, lot_id, condition, quantity)
    SELECT organization_id, id, 'available', received_quantity FROM legacy;

    -- ─── Cost of goods sold ──────────────────────────────────────────────────────
    ALTER TABLE sale_items
      ADD COLUMN product_unit_id uuid,
      ADD COLUMN unit_factor integer NOT NULL DEFAULT 1 CHECK (unit_factor >= 1), -- base units per unit sold
      ADD COLUMN cost_kobo bigint CHECK (cost_kobo >= 0);
    ALTER TABLE sale_items ADD FOREIGN KEY (organization_id, product_unit_id) REFERENCES product_units (organization_id, id);
    ALTER TABLE sales ADD COLUMN cost_kobo bigint CHECK (cost_kobo >= 0);

    ${tenantRls('product_units')}
    ${tenantRls('stock_lots')}
    ${tenantRls('stock_lot_levels')}
  `,
    )
    .execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql
    .raw(
      `
    ALTER TABLE sales DROP COLUMN IF EXISTS cost_kobo;
    ALTER TABLE sale_items DROP COLUMN IF EXISTS cost_kobo, DROP COLUMN IF EXISTS unit_factor, DROP COLUMN IF EXISTS product_unit_id;
    DROP INDEX IF EXISTS stock_movements_ref_idx;
    DROP INDEX IF EXISTS stock_movements_lot_idx;
    DROP INDEX stock_movements_batch_uidx;
    CREATE UNIQUE INDEX stock_movements_batch_uidx ON stock_movements (organization_id, batch_id, product_id, location_id, type);
    ALTER TABLE stock_movements DROP CONSTRAINT stock_movements_condition_change_has_lot;
    ALTER TABLE stock_movements DROP CONSTRAINT stock_movements_type_check;
    ALTER TABLE stock_movements ADD CONSTRAINT stock_movements_type_check CHECK (type IN (
      'opening','purchase','sale','sale_reversal','wastage','correction','stock_count','transfer_out','transfer_in','delivery_return'));
    ALTER TABLE stock_movements DROP COLUMN IF EXISTS cost_kobo, DROP COLUMN IF EXISTS condition, DROP COLUMN IF EXISTS lot_id;
    DROP TABLE IF EXISTS stock_lot_levels;
    DROP TABLE IF EXISTS stock_lots;
    ALTER TABLE products DROP COLUMN IF EXISTS purchase_unit_id, DROP COLUMN IF EXISTS display_unit_id;
    DROP TABLE IF EXISTS product_units;
    ALTER TABLE products DROP COLUMN IF EXISTS item_type, DROP COLUMN IF EXISTS is_sellable, DROP COLUMN IF EXISTS is_purchasable,
      DROP COLUMN IF EXISTS tracks_batches, DROP COLUMN IF EXISTS expiry_warning_days, DROP COLUMN IF EXISTS average_cost;
    DROP TRIGGER IF EXISTS organizations_costing_locked ON organizations;
    DROP FUNCTION IF EXISTS organizations_costing_locked();
    ALTER TABLE organizations DROP COLUMN IF EXISTS costing_method, DROP COLUMN IF EXISTS default_expiry_warning_days;
  `,
    )
    .execute(db);
}
