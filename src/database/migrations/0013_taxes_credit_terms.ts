import { Kysely, sql } from 'kysely';
import { APP_ROLE, SYSTEM_ROLE } from '../roles';
import { appendOnly, tenantRls } from './helpers';

/**
 * Taxes (Settings > Taxes) with a per-sale snapshot of every tax charged, and credit terms
 * (a due date on each debt, fixed when the credit was given).
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql
    .raw(
      `
    -- ─── Taxes ───────────────────────────────────────────────────────────────────
    CREATE TABLE taxes (
      id              uuid PRIMARY KEY,
      organization_id uuid NOT NULL REFERENCES organizations(id),
      name            text NOT NULL CHECK (length(trim(name)) > 0),
      rate_type       text NOT NULL CHECK (rate_type IN ('percent','fixed')),
      rate_bps        integer CHECK (rate_bps BETWEEN 0 AND 10000),  -- 750 = 7.5%
      amount_kobo     bigint CHECK (amount_kobo >= 0),               -- fixed amount per unit
      application     text NOT NULL CHECK (application IN ('inclusive','exclusive')),
      scope           text NOT NULL DEFAULT 'all' CHECK (scope IN ('all','categories','products')),
      categories      text[] NOT NULL DEFAULT '{}',
      is_active       boolean NOT NULL DEFAULT true,
      created_at      timestamptz NOT NULL DEFAULT now(),
      updated_at      timestamptz NOT NULL DEFAULT now(),
      UNIQUE (organization_id, id),
      CHECK ((rate_type = 'percent') = (rate_bps IS NOT NULL)),
      CHECK ((rate_type = 'fixed') = (amount_kobo IS NOT NULL)),
      CHECK (scope <> 'categories' OR cardinality(categories) > 0)
    );
    CREATE UNIQUE INDEX taxes_org_name_uidx ON taxes (organization_id, lower(name));
    CREATE TRIGGER taxes_updated_at BEFORE UPDATE ON taxes FOR EACH ROW EXECUTE FUNCTION set_updated_at();
    REVOKE DELETE ON taxes FROM ${APP_ROLE}, ${SYSTEM_ROLE};

    CREATE TABLE tax_products (
      organization_id uuid NOT NULL REFERENCES organizations(id),
      tax_id          uuid NOT NULL,
      product_id      uuid NOT NULL,
      PRIMARY KEY (organization_id, tax_id, product_id),
      FOREIGN KEY (organization_id, tax_id)     REFERENCES taxes (organization_id, id),
      FOREIGN KEY (organization_id, product_id) REFERENCES products (organization_id, id)
    );

    -- ─── Tax on sales ────────────────────────────────────────────────────────────
    ALTER TABLE sales
      ADD COLUMN tax_kobo          bigint NOT NULL DEFAULT 0 CHECK (tax_kobo >= 0),          -- added at checkout
      ADD COLUMN tax_included_kobo bigint NOT NULL DEFAULT 0 CHECK (tax_included_kobo >= 0); -- inside the prices

    DO $$ DECLARE c record; BEGIN
      FOR c IN SELECT conname FROM pg_constraint
                WHERE conrelid = 'sales'::regclass AND contype = 'c'
                  AND pg_get_constraintdef(oid) ILIKE '%total_kobo = (subtotal_kobo - discount_kobo)%'
      LOOP EXECUTE format('ALTER TABLE sales DROP CONSTRAINT %I', c.conname); END LOOP;
    END $$;
    ALTER TABLE sales ADD CONSTRAINT sales_total_includes_tax CHECK (total_kobo = subtotal_kobo - discount_kobo + tax_kobo);

    -- Exactly what was charged, so changing a tax later never rewrites a past receipt.
    CREATE TABLE sale_taxes (
      id              uuid PRIMARY KEY,
      organization_id uuid NOT NULL REFERENCES organizations(id),
      sale_id         uuid NOT NULL,
      tax_id          uuid NOT NULL,
      name            text NOT NULL,
      rate_type       text NOT NULL,
      rate_bps        integer,
      amount_kobo     bigint,
      application     text NOT NULL CHECK (application IN ('inclusive','exclusive')),
      taxable_kobo    bigint NOT NULL CHECK (taxable_kobo >= 0),
      tax_kobo        bigint NOT NULL CHECK (tax_kobo >= 0),
      FOREIGN KEY (organization_id, sale_id) REFERENCES sales (organization_id, id),
      FOREIGN KEY (organization_id, tax_id)  REFERENCES taxes (organization_id, id)
    );
    CREATE INDEX sale_taxes_sale_idx ON sale_taxes (organization_id, sale_id);

    -- ─── Credit terms ────────────────────────────────────────────────────────────
    ALTER TABLE organizations ADD COLUMN default_credit_terms_days integer DEFAULT 30 CHECK (default_credit_terms_days BETWEEN 0 AND 3650);
    ALTER TABLE customers     ADD COLUMN credit_terms_days integer CHECK (credit_terms_days BETWEEN 0 AND 3650);
    ALTER TABLE debt_records  ADD COLUMN due_date date;

    -- Existing debts: due 30 days after the credit sale, in the business's own calendar.
    ALTER TABLE debt_records DISABLE TRIGGER debt_records_guard_update;
    UPDATE debt_records d
       SET due_date = ((d.created_at AT TIME ZONE o.timezone)::date + 30)
      FROM organizations o
     WHERE o.id = d.organization_id;
    ALTER TABLE debt_records ENABLE TRIGGER debt_records_guard_update;
    CREATE INDEX debt_records_due_idx ON debt_records (organization_id, due_date) WHERE status = 'open';

    ALTER TABLE debt_overdue_alerts DROP CONSTRAINT debt_overdue_alerts_bucket_check;
    ALTER TABLE debt_overdue_alerts ADD CONSTRAINT debt_overdue_alerts_bucket_check
      CHECK (bucket IN ('days31to60','days61to90','days90plus','past_due'));

    ${tenantRls('taxes')}
    ${tenantRls('tax_products')}
    ${tenantRls('sale_taxes')}
    ${appendOnly('sale_taxes')}
  `,
    )
    .execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql
    .raw(
      `
    ALTER TABLE debt_overdue_alerts DROP CONSTRAINT debt_overdue_alerts_bucket_check;
    DELETE FROM debt_overdue_alerts WHERE bucket = 'past_due';
    ALTER TABLE debt_overdue_alerts ADD CONSTRAINT debt_overdue_alerts_bucket_check CHECK (bucket IN ('days31to60','days61to90','days90plus'));
    DROP INDEX IF EXISTS debt_records_due_idx;
    ALTER TABLE debt_records DISABLE TRIGGER debt_records_guard_update;
    ALTER TABLE debt_records DROP COLUMN IF EXISTS due_date;
    ALTER TABLE debt_records ENABLE TRIGGER debt_records_guard_update;
    ALTER TABLE customers DROP COLUMN IF EXISTS credit_terms_days;
    ALTER TABLE organizations DROP COLUMN IF EXISTS default_credit_terms_days;
    DROP TABLE IF EXISTS sale_taxes;
    ALTER TABLE sales DROP CONSTRAINT sales_total_includes_tax;
    ALTER TABLE sales ADD CHECK (total_kobo = subtotal_kobo - discount_kobo);
    ALTER TABLE sales DROP COLUMN tax_included_kobo, DROP COLUMN tax_kobo;
    DROP TABLE IF EXISTS tax_products;
    DROP TABLE IF EXISTS taxes;
  `,
    )
    .execute(db);
}
