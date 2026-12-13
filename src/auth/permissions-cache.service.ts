import { Injectable } from '@nestjs/common';
import { effectivePermissions, type Permission } from '../common/permissions';
import type { Role } from '../database/database.types';
import { TenantDatabase } from '../database/tenant-database.service';

export interface UserAccess {
  roleId: string;
  roleName: string;
  kind: Role;
  permissions: ReadonlySet<Permission>;
  isActive: boolean;
  /** Branches this person may work at; empty = every branch. */
  branchIds: string[];
}

const TTL_MS = 30_000;

/**
 * Each request's access, looked up rather than trusted from the login token: deactivating
 * someone or changing their role takes effect within 30 seconds on every API instance (at once
 * on this one), not when their token happens to expire.
 */
@Injectable()
export class PermissionsCache {
  private readonly cache = new Map<string, { value: UserAccess | null; expires: number }>();

  constructor(private readonly tenantDb: TenantDatabase) {}

  async forUser(organizationId: string, userId: string): Promise<UserAccess | null> {
    const key = `${organizationId}:${userId}`;
    const hit = this.cache.get(key);
    if (hit && hit.expires > Date.now()) return hit.value;

    const value = await this.tenantDb.forOrganization(organizationId, async (trx) => {
      const row = await trx
        .selectFrom('users as u')
        .innerJoin('roles as r', 'r.id', 'u.role_id')
        .select(['u.role_id', 'r.name', 'r.kind', 'r.permissions', 'u.is_active'])
        .where('u.id', '=', userId)
        .executeTakeFirst();
      if (!row) return null;
      const branches = await trx.selectFrom('user_branches').select('location_id').where('user_id', '=', userId).execute();
      return {
        roleId: row.role_id,
        roleName: row.name,
        kind: row.kind,
        permissions: effectivePermissions(row.kind, row.permissions),
        isActive: row.is_active,
        branchIds: branches.map((b) => b.location_id),
      };
    });
    this.cache.set(key, { value, expires: Date.now() + TTL_MS });
    return value;
  }

  invalidateUser(organizationId: string, userId: string): void {
    this.cache.delete(`${organizationId}:${userId}`);
  }

  /** A role's permissions changed: everyone on it is affected. */
  invalidateOrganization(organizationId: string): void {
    for (const key of this.cache.keys()) if (key.startsWith(`${organizationId}:`)) this.cache.delete(key);
  }
}
