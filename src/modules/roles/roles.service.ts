import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { sql, Transaction } from 'kysely';
import type { AuthContext } from '../../auth/auth.types';
import { PermissionsCache } from '../../auth/permissions-cache.service';
import { PG_UNIQUE_VIOLATION, pgErrorCode } from '../../common/db/pg-errors';
import { uuidv7 } from '../../common/ids/uuidv7';
import { ALL_PERMISSIONS, covers, effectivePermissions, PERMISSIONS, type Permission } from '../../common/permissions';
import type { DB } from '../../database/database.types';
import { TenantDatabase } from '../../database/tenant-database.service';
import { EventPublisher } from '../../events/event-publisher.service';
import { EventTypes } from '../../events/event-types';
import type { CreateRoleDto, PermissionInfoDto, RoleDto, UpdateRoleDto } from './dto/roles.dto';

@Injectable()
export class RolesService {
  constructor(
    private readonly tenantDb: TenantDatabase,
    private readonly events: EventPublisher,
    private readonly access: PermissionsCache,
  ) {}

  catalog(): PermissionInfoDto[] {
    return ALL_PERMISSIONS.map((key) => ({ key, group: PERMISSIONS[key].group, label: PERMISSIONS[key].label }));
  }

  async list(): Promise<RoleDto[]> {
    return this.tenantDb.transaction((trx) => this.load(trx));
  }

  async create(auth: AuthContext, dto: CreateRoleDto): Promise<RoleDto> {
    this.assertCanGrant(auth, dto.permissions);
    return this.friendly(() =>
      this.tenantDb.transaction(async (trx) => {
        const id = uuidv7();
        await trx
          .insertInto('roles')
          .values({ id, organization_id: auth.organizationId, name: dto.name.trim(), kind: 'custom', permissions: dto.permissions })
          .execute();
        await this.events.record(trx, {
          type: EventTypes.RoleCreated,
          aggregateType: 'role',
          aggregateId: id,
          payload: { after: { name: dto.name.trim(), permissions: dto.permissions } },
        });
        return (await this.load(trx, id))[0]!;
      }),
    );
  }

  async update(auth: AuthContext, id: string, dto: UpdateRoleDto): Promise<RoleDto> {
    try {
      return await this.friendly(() =>
        this.tenantDb.transaction(async (trx) => {
          const [role] = await this.load(trx, id);
          if (!role) throw new NotFoundException('Role not found');
          if (!role.editable) throw new BadRequestException('The Owner role always has every permission and cannot be changed');
          if (dto.name !== undefined && role.kind !== 'custom' && dto.name.trim() !== role.name) {
            throw new BadRequestException('Built-in roles keep their names');
          }
          if (dto.permissions) {
            this.assertCanGrant(auth, dto.permissions);
            // You can't take away your own ability to manage roles (brief: guard rails).
            if (role.id === auth.roleId && !dto.permissions.includes('roles.manage')) {
              throw new BadRequestException("You can't remove your own access to roles");
            }
          }
          if (dto.isActive === false) {
            if (role.kind !== 'custom') throw new BadRequestException('Built-in roles cannot be deactivated');
            if (role.staffCount > 0) throw new ConflictException(`${role.staffCount} active staff have this role. Give them another role first.`);
          }

          await trx
            .updateTable('roles')
            .set({
              ...(dto.name !== undefined ? { name: dto.name.trim() } : {}),
              ...(dto.permissions !== undefined ? { permissions: dto.permissions } : {}),
              ...(dto.isActive !== undefined ? { is_active: dto.isActive } : {}),
            })
            .where('id', '=', id)
            .execute();
          const [after] = await this.load(trx, id);
          await this.events.record(trx, {
            type: EventTypes.RoleUpdated,
            aggregateType: 'role',
            aggregateId: id,
            payload: {
              name: after!.name,
              staffAffected: after!.staffCount,
              before: { name: role.name, permissions: role.permissions, isActive: role.isActive },
              after: { name: after!.name, permissions: after!.permissions, isActive: after!.isActive },
            },
          });
          return after!;
        }),
      );
    } finally {
      this.access.invalidateOrganization(auth.organizationId);
    }
  }

  /** Nobody grants what they don't hold. */
  private assertCanGrant(auth: AuthContext, permissions: Permission[]): void {
    const missing = permissions.filter((p) => !auth.permissions.has(p));
    if (missing.length > 0 || !covers(auth.permissions, permissions)) {
      throw new ForbiddenException(`You can't grant what your own role can't do: ${missing.map((p) => PERMISSIONS[p].label.toLowerCase()).join('; ')}`);
    }
  }

  private async load(trx: Transaction<DB>, id?: string): Promise<RoleDto[]> {
    const rows = await trx
      .selectFrom('roles as r')
      .select([
        'r.id',
        'r.name',
        'r.kind',
        'r.permissions',
        'r.is_active',
        (eb) =>
          eb
            .selectFrom('users as u')
            .select(sql<number>`count(*)`.as('n'))
            .whereRef('u.role_id', '=', 'r.id')
            .where('u.is_active', '=', true)
            .as('staff_count'),
      ])
      .$if(!!id, (qb) => qb.where('r.id', '=', id!))
      .orderBy(sql`case r.kind when 'owner' then 0 when 'manager' then 1 when 'cashier' then 2 when 'driver' then 3 else 4 end`)
      .orderBy('r.name')
      .execute();
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      kind: r.kind,
      permissions: [...effectivePermissions(r.kind, r.permissions)],
      isActive: r.is_active,
      staffCount: Number(r.staff_count ?? 0),
      editable: r.kind !== 'owner',
    }));
  }

  private async friendly<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (pgErrorCode(err) === PG_UNIQUE_VIOLATION) throw new ConflictException('A role with this name already exists');
      throw err;
    }
  }
}
