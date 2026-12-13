import { Kysely, sql } from 'kysely';
import { BUILT_IN_ROLES } from '../../common/permissions';
import { APP_ROLE, SYSTEM_ROLE } from '../roles';
import { appendOnly, tenantRls } from './helpers';

const pgArray = (items: readonly string[]) => (items.length ? `ARRAY[${items.map((p) => `'${p}'`).join(',')}]::text[]` : `'{}'::text[]`);

/**
 * Editable roles and permissions, approval rules, branch access per staff member, recorded
 * approvals, and cart events (items removed / sales cleared at the till).
 *
 * The database itself guarantees that every business has its four built-in roles, that a staff
 * member's role type always matches their role, and that the last active owner can't be removed.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  const seeds = (Object.entries(BUILT_IN_ROLES) as [string, { name: string; permissions: readonly string[] }][])
    .map(([kind, r]) => `(gen_random_uuid(), org_id, '${r.name}', '${kind}', ${pgArray(r.permissions)})`)
    .join(',\n        ');

  await sql
    .raw(
      `
    -- ─── Roles ───────────────────────────────────────────────────────────────────
    CREATE TABLE roles (
      id              uuid PRIMARY KEY,
      organization_id uuid NOT NULL REFERENCES organizations(id),
      name            text NOT NULL CHECK (length(trim(name)) > 0),
      kind            text NOT NULL CHECK (kind IN ('owner','manager','cashier','driver','custom')),
      permissions     text[] NOT NULL DEFAULT '{}',
      is_active       boolean NOT NULL DEFAULT true,
      created_at      timestamptz NOT NULL DEFAULT now(),
      updated_at      timestamptz NOT NULL DEFAULT now(),
      UNIQUE (organization_id, id)
    );
    CREATE UNIQUE INDEX roles_org_name_uidx    ON roles (organization_id, lower(name));
    CREATE UNIQUE INDEX roles_org_builtin_uidx ON roles (organization_id, kind) WHERE kind <> 'custom';
    CREATE TRIGGER roles_updated_at BEFORE UPDATE ON roles FOR EACH ROW EXECUTE FUNCTION set_updated_at();
    REVOKE DELETE ON roles FROM ${APP_ROLE}, ${SYSTEM_ROLE};

    -- The Owner role is fixed: always every permission (enforced in code), never renamed or switched off.
    CREATE FUNCTION roles_guard_update() RETURNS trigger
      LANGUAGE plpgsql
      AS $$ BEGIN
        IF NEW.kind <> OLD.kind THEN RAISE EXCEPTION 'a role''s type cannot change'; END IF;
        IF OLD.kind = 'owner' AND (NEW.name <> OLD.name OR NEW.is_active <> OLD.is_active OR NEW.permissions <> OLD.permissions) THEN
          RAISE EXCEPTION 'the Owner role cannot be changed';
        END IF;
        IF OLD.kind <> 'custom' AND NEW.name <> OLD.name THEN RAISE EXCEPTION 'built-in roles keep their names'; END IF;
        IF OLD.kind <> 'custom' AND NOT NEW.is_active THEN RAISE EXCEPTION 'built-in roles cannot be deactivated'; END IF;
        RETURN NEW;
      END $$;
    CREATE TRIGGER roles_guard_update BEFORE UPDATE ON roles FOR EACH ROW EXECUTE FUNCTION roles_guard_update();

    -- Every business gets the built-in roles the moment it exists.
    CREATE FUNCTION seed_builtin_roles(org_id uuid) RETURNS void
      LANGUAGE plpgsql
      AS $$ BEGIN
        INSERT INTO roles (id, organization_id, name, kind, permissions) VALUES
        ${seeds}
        ON CONFLICT DO NOTHING;
      END $$;
    CREATE FUNCTION organizations_seed_roles() RETURNS trigger
      LANGUAGE plpgsql
      AS $$ BEGIN PERFORM seed_builtin_roles(NEW.id); RETURN NEW; END $$;
    CREATE TRIGGER organizations_seed_roles AFTER INSERT ON organizations
      FOR EACH ROW EXECUTE FUNCTION organizations_seed_roles();

    DO $$ DECLARE o record; BEGIN
      FOR o IN SELECT id FROM organizations LOOP PERFORM seed_builtin_roles(o.id); END LOOP;
    END $$;

    -- ─── Staff ↔ roles ───────────────────────────────────────────────────────────
    ALTER TABLE users DROP CONSTRAINT users_role_check;
    ALTER TABLE users ADD CONSTRAINT users_role_check CHECK (role IN ('owner','manager','cashier','driver','custom'));
    ALTER TABLE users ADD COLUMN role_id uuid;
    UPDATE users u SET role_id = r.id FROM roles r WHERE r.organization_id = u.organization_id AND r.kind = u.role;
    ALTER TABLE users ALTER COLUMN role_id SET NOT NULL;
    ALTER TABLE users ADD FOREIGN KEY (organization_id, role_id) REFERENCES roles (organization_id, id);
    CREATE INDEX users_role_idx ON users (organization_id, role_id);

    -- users.role is the role's type, derived from role_id (or, for older code paths, role_id is
    -- found from the type). And a business can never lose its last active owner.
    CREATE FUNCTION users_role_sync() RETURNS trigger
      LANGUAGE plpgsql
      AS $$ BEGIN
        IF NEW.role_id IS NULL THEN
          SELECT id INTO NEW.role_id FROM roles
           WHERE organization_id = NEW.organization_id AND kind = NEW.role AND kind <> 'custom';
          IF NEW.role_id IS NULL THEN RAISE EXCEPTION 'no % role in this business', NEW.role; END IF;
        END IF;
        SELECT kind INTO NEW.role FROM roles WHERE organization_id = NEW.organization_id AND id = NEW.role_id;
        IF NOT FOUND THEN RAISE EXCEPTION 'unknown role'; END IF;

        IF TG_OP = 'UPDATE' AND OLD.role = 'owner' AND OLD.is_active
           AND (NEW.role <> 'owner' OR NOT NEW.is_active)
           AND NOT EXISTS (SELECT 1 FROM users WHERE organization_id = NEW.organization_id AND id <> NEW.id AND role = 'owner' AND is_active) THEN
          RAISE EXCEPTION 'a business must keep at least one active owner' USING ERRCODE = 'check_violation';
        END IF;
        RETURN NEW;
      END $$;
    CREATE TRIGGER users_role_sync BEFORE INSERT OR UPDATE OF role, role_id, is_active ON users
      FOR EACH ROW EXECUTE FUNCTION users_role_sync();

    -- Branches a staff member may work at. None listed = every branch.
    CREATE TABLE user_branches (
      organization_id uuid NOT NULL REFERENCES organizations(id),
      user_id         uuid NOT NULL,
      location_id     uuid NOT NULL,
      PRIMARY KEY (organization_id, user_id, location_id),
      FOREIGN KEY (organization_id, user_id)     REFERENCES users (organization_id, id),
      FOREIGN KEY (organization_id, location_id) REFERENCES locations (organization_id, id)
    );

    -- ─── Approvals ───────────────────────────────────────────────────────────────
    ALTER TABLE organizations ADD COLUMN approval_rules jsonb NOT NULL DEFAULT '{}'::jsonb;

    -- A manager's PIN given at a till for an action the till handles itself (removing an item,
    -- clearing a sale). The till quotes the approval id when it reports the action.
    CREATE TABLE approvals (
      id              uuid PRIMARY KEY,
      organization_id uuid NOT NULL REFERENCES organizations(id),
      action          text NOT NULL,
      requested_by    uuid NOT NULL,
      approver_id     uuid NOT NULL,
      context         jsonb NOT NULL DEFAULT '{}'::jsonb,
      created_at      timestamptz NOT NULL DEFAULT now(),
      UNIQUE (organization_id, id),
      FOREIGN KEY (organization_id, requested_by) REFERENCES users (organization_id, id),
      FOREIGN KEY (organization_id, approver_id)  REFERENCES users (organization_id, id)
    );
    CREATE INDEX approvals_org_created_idx ON approvals (organization_id, created_at DESC);

    -- Items removed from, or whole sales cleared at, the till: facts, recorded whether approved or not.
    CREATE TABLE cart_events (
      id                  uuid PRIMARY KEY,
      organization_id     uuid NOT NULL REFERENCES organizations(id),
      type                text NOT NULL CHECK (type IN ('item_removed','sale_cleared')),
      actor_id            uuid NOT NULL,
      register_session_id uuid,
      value_kobo          bigint NOT NULL CHECK (value_kobo >= 0),
      items               jsonb NOT NULL DEFAULT '[]'::jsonb,
      approval_id         uuid,
      approval_required   boolean NOT NULL,
      approved            boolean NOT NULL,
      occurred_at         timestamptz NOT NULL,
      created_at          timestamptz NOT NULL DEFAULT now(),
      FOREIGN KEY (organization_id, actor_id)            REFERENCES users (organization_id, id),
      FOREIGN KEY (organization_id, register_session_id) REFERENCES register_sessions (organization_id, id),
      FOREIGN KEY (organization_id, approval_id)         REFERENCES approvals (organization_id, id)
    );
    CREATE INDEX cart_events_org_occurred_idx ON cart_events (organization_id, occurred_at DESC);

    ${tenantRls('roles')}
    ${tenantRls('user_branches')}
    ${tenantRls('approvals')}
    ${tenantRls('cart_events')}
    ${appendOnly('approvals')}
    ${appendOnly('cart_events')}
  `,
    )
    .execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql
    .raw(
      `
    DROP TABLE IF EXISTS cart_events;
    DROP TABLE IF EXISTS approvals;
    ALTER TABLE organizations DROP COLUMN IF EXISTS approval_rules;
    DROP TABLE IF EXISTS user_branches;
    DROP TRIGGER IF EXISTS users_role_sync ON users;
    DROP FUNCTION IF EXISTS users_role_sync();
    ALTER TABLE users DROP COLUMN IF EXISTS role_id;
    UPDATE users SET role = 'cashier' WHERE role = 'custom';
    ALTER TABLE users DROP CONSTRAINT users_role_check;
    ALTER TABLE users ADD CONSTRAINT users_role_check CHECK (role IN ('owner','manager','cashier','driver'));
    DROP TRIGGER IF EXISTS organizations_seed_roles ON organizations;
    DROP FUNCTION IF EXISTS organizations_seed_roles();
    DROP FUNCTION IF EXISTS seed_builtin_roles(uuid);
    DROP TABLE IF EXISTS roles;
    DROP FUNCTION IF EXISTS roles_guard_update();
  `,
    )
    .execute(db);
}
