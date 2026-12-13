import { Kysely, sql } from 'kysely';
import { APP_ROLE, SYSTEM_ROLE } from '../roles';
import { tenantRls } from './helpers';

/**
 * Organization settings foundation: business profile, per-branch opening hours, payment
 * methods and bank accounts, modules, receipt and required-field settings, and the device
 * details behind "where I'm signed in".
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql
    .raw(
      `
    -- ─── Business profile ────────────────────────────────────────────────────────
    ALTER TABLE organizations
      ADD COLUMN phone         text,
      ADD COLUMN email         text,
      ADD COLUMN address       text,
      ADD COLUMN business_type text NOT NULL DEFAULT 'other'
        CHECK (business_type IN ('water_production','pharmacy','retail_shop','distributor','other')),
      ADD COLUMN logo_key      text,
      ADD COLUMN language      text NOT NULL DEFAULT 'en',
      -- Payment methods the tills offer. Cash is always among them.
      ADD COLUMN enabled_payment_methods text[] NOT NULL
        DEFAULT ARRAY['cash','transfer','card','wallet','credit','pay_on_delivery']
        CHECK ('cash' = ANY (enabled_payment_methods)),
      ADD COLUMN wallet_cash_topups boolean NOT NULL DEFAULT true,
      ADD COLUMN receipt_settings  jsonb NOT NULL DEFAULT '{}'::jsonb,
      ADD COLUMN required_fields   jsonb NOT NULL DEFAULT '{}'::jsonb;

    -- Module keys, aligned with the settings brief. Everything was on before; keep it on.
    ALTER TABLE organizations ALTER COLUMN enabled_modules
      SET DEFAULT ARRAY['inventory','customers','credit','deliveries','insights'];
    ALTER TABLE organizations DISABLE TRIGGER organizations_updated_at;
    UPDATE organizations SET enabled_modules = ARRAY['inventory','customers','credit','deliveries','insights'];
    ALTER TABLE organizations ENABLE TRIGGER organizations_updated_at;

    -- The currency can never change once money has been recorded in it.
    CREATE FUNCTION organizations_currency_locked() RETURNS trigger
      LANGUAGE plpgsql
      AS $$ BEGIN
        IF NEW.currency <> OLD.currency AND EXISTS (SELECT 1 FROM sales WHERE organization_id = NEW.id) THEN
          RAISE EXCEPTION 'currency cannot change after sales have been recorded' USING ERRCODE = 'check_violation';
        END IF;
        RETURN NEW;
      END $$;
    CREATE TRIGGER organizations_currency_locked BEFORE UPDATE OF currency ON organizations
      FOR EACH ROW EXECUTE FUNCTION organizations_currency_locked();

    -- ─── Branch hours ────────────────────────────────────────────────────────────
    ALTER TABLE locations
      ADD COLUMN late_close_buffer_minutes integer NOT NULL DEFAULT 60 CHECK (late_close_buffer_minutes BETWEEN 0 AND 720);

    -- One row per open day; a missing day means closed. closes_at earlier than opens_at
    -- means the branch closes after midnight.
    CREATE TABLE location_hours (
      organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id     uuid NOT NULL,
      weekday         smallint NOT NULL CHECK (weekday BETWEEN 0 AND 6), -- 0 = Sunday
      opens_at        time NOT NULL,
      closes_at       time NOT NULL CHECK (closes_at <> opens_at),
      PRIMARY KEY (organization_id, location_id, weekday),
      FOREIGN KEY (organization_id, location_id) REFERENCES locations (organization_id, id)
    );

    -- ─── Payments ────────────────────────────────────────────────────────────────
    ALTER TABLE sale_payments DROP CONSTRAINT sale_payments_method_check;
    ALTER TABLE sale_payments ADD CONSTRAINT sale_payments_method_check
      CHECK (method IN ('cash','transfer','card','mobile_money','wallet','credit','pay_on_delivery'));

    CREATE TABLE bank_accounts (
      id              uuid PRIMARY KEY,
      organization_id uuid NOT NULL REFERENCES organizations(id),
      bank_name       text NOT NULL CHECK (length(trim(bank_name)) > 0),
      bank_code       text,
      account_name    text NOT NULL CHECK (length(trim(account_name)) > 0),
      account_number  text NOT NULL CHECK (account_number ~ '^[0-9A-Za-z-]{4,34}$'),
      all_branches    boolean NOT NULL DEFAULT true,
      is_default      boolean NOT NULL DEFAULT false,
      is_active       boolean NOT NULL DEFAULT true,
      created_at      timestamptz NOT NULL DEFAULT now(),
      updated_at      timestamptz NOT NULL DEFAULT now(),
      UNIQUE (organization_id, id),
      UNIQUE (organization_id, bank_name, account_number)
    );
    CREATE UNIQUE INDEX bank_accounts_one_default ON bank_accounts (organization_id) WHERE is_default AND is_active;
    CREATE TRIGGER bank_accounts_updated_at BEFORE UPDATE ON bank_accounts FOR EACH ROW EXECUTE FUNCTION set_updated_at();
    REVOKE DELETE ON bank_accounts FROM ${APP_ROLE}, ${SYSTEM_ROLE};

    -- Branches a bank account is shown at, when it isn't shown at all of them.
    CREATE TABLE bank_account_branches (
      organization_id uuid NOT NULL REFERENCES organizations(id),
      bank_account_id uuid NOT NULL,
      location_id     uuid NOT NULL,
      PRIMARY KEY (organization_id, bank_account_id, location_id),
      FOREIGN KEY (organization_id, bank_account_id) REFERENCES bank_accounts (organization_id, id),
      FOREIGN KEY (organization_id, location_id) REFERENCES locations (organization_id, id)
    );

    -- ─── "Where I'm signed in" ───────────────────────────────────────────────────
    ALTER TABLE auth_sessions ADD COLUMN user_agent text;

    ${tenantRls('location_hours')}
    ${tenantRls('bank_accounts')}
    ${tenantRls('bank_account_branches')}
  `,
    )
    .execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql
    .raw(
      `
    ALTER TABLE auth_sessions DROP COLUMN IF EXISTS user_agent;
    DROP TABLE IF EXISTS bank_account_branches;
    DROP TABLE IF EXISTS bank_accounts;
    ALTER TABLE sale_payments DROP CONSTRAINT sale_payments_method_check;
    ALTER TABLE sale_payments ADD CONSTRAINT sale_payments_method_check
      CHECK (method IN ('cash','transfer','card','wallet','credit','pay_on_delivery'));
    DROP TABLE IF EXISTS location_hours;
    ALTER TABLE locations DROP COLUMN IF EXISTS late_close_buffer_minutes;
    DROP TRIGGER IF EXISTS organizations_currency_locked ON organizations;
    DROP FUNCTION IF EXISTS organizations_currency_locked();
    ALTER TABLE organizations
      DROP COLUMN IF EXISTS phone, DROP COLUMN IF EXISTS email, DROP COLUMN IF EXISTS address,
      DROP COLUMN IF EXISTS business_type, DROP COLUMN IF EXISTS logo_key, DROP COLUMN IF EXISTS language,
      DROP COLUMN IF EXISTS enabled_payment_methods, DROP COLUMN IF EXISTS wallet_cash_topups,
      DROP COLUMN IF EXISTS receipt_settings, DROP COLUMN IF EXISTS required_fields;
  `,
    )
    .execute(db);
}
