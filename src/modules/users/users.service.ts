import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import type { Transaction } from 'kysely';
import type { AuthContext } from '../../auth/auth.types';
import { PasswordHasher } from '../../auth/password-hasher.service';
import { PermissionsCache } from '../../auth/permissions-cache.service';
import { PG_CHECK_VIOLATION, PG_FOREIGN_KEY_VIOLATION, PG_UNIQUE_VIOLATION, pgErrorCode } from '../../common/db/pg-errors';
import { uuidv7 } from '../../common/ids/uuidv7';
import { covers, effectivePermissions } from '../../common/permissions';
import { normalizePhone } from '../../common/phone';
import type { DB } from '../../database/database.types';
import { TenantDatabase } from '../../database/tenant-database.service';
import { EventPublisher } from '../../events/event-publisher.service';
import { EventTypes } from '../../events/event-types';
import type { CreateUserDto, UpdateUserDto, UserDto } from './dto/users.dto';

type Trx = Transaction<DB>;

/**
 * Staff. The one rule that matters: nobody manages someone whose role can do more than their
 * own, or gives a role that can do more than their own. Owners can manage everyone.
 */
@Injectable()
export class UsersService {
  constructor(
    private readonly tenantDb: TenantDatabase,
    private readonly passwords: PasswordHasher,
    private readonly events: EventPublisher,
    private readonly access: PermissionsCache,
  ) {}

  async list(): Promise<UserDto[]> {
    return this.tenantDb.transaction(async (trx) => this.load(trx));
  }

  async create(actor: AuthContext, dto: CreateUserDto): Promise<UserDto> {
    const email = dto.email?.trim().toLowerCase() ?? null;
    if (dto.password && !email && !dto.phone) {
      throw new BadRequestException('A user with a password needs an email or phone number to sign in with');
    }
    const [passwordHash, pinHash] = await Promise.all([
      dto.password ? this.passwords.hash(dto.password) : Promise.resolve(null),
      dto.pin ? this.passwords.hash(dto.pin) : Promise.resolve(null),
    ]);
    const id = uuidv7();

    return this.friendly(() =>
      this.tenantDb.transaction(async (trx) => {
        const role = await this.role(trx, dto.roleId, dto.role);
        this.assertCanGive(actor, role);
        const { country_code } = await trx.selectFrom('organizations').select('country_code').executeTakeFirstOrThrow();
        const phone = dto.phone ? normalizePhone(dto.phone, country_code) : null;
        if (dto.phone && !phone) throw new BadRequestException('That phone number is not valid');

        await trx
          .insertInto('users')
          .values({
            id,
            organization_id: actor.organizationId,
            full_name: dto.fullName.trim(),
            email,
            phone,
            role: role.kind,
            role_id: role.id,
            password_hash: passwordHash,
            pin_hash: pinHash,
            default_location_id: dto.defaultLocationId ?? null,
          })
          .execute();
        await this.setBranches(trx, actor.organizationId, id, dto.branchIds ?? []);

        const [user] = await this.load(trx, id);
        await this.events.record(trx, {
          type: EventTypes.UserCreated,
          aggregateType: 'user',
          aggregateId: id,
          payload: {
            after: {
              fullName: user!.fullName,
              roleName: user!.roleName,
              email: user!.email,
              phone: user!.phone,
              branchIds: user!.branchIds,
              hasPassword: user!.hasPassword,
              hasPin: user!.hasPin,
            },
          },
        });
        return user!;
      }),
    );
  }

  async update(actor: AuthContext, id: string, dto: UpdateUserDto): Promise<UserDto> {
    if (id === actor.userId && (dto.roleId !== undefined || dto.isActive === false)) {
      throw new ForbiddenException("You can't change your own role or deactivate yourself");
    }
    try {
      return await this.friendly(() =>
        this.tenantDb.transaction(async (trx) => {
          const [before] = await this.load(trx, id);
          if (!before) throw new NotFoundException('Staff member not found');
          await this.assertCanManage(actor, id);

          const changes: Record<string, unknown> = {};
          if (dto.fullName !== undefined) changes.full_name = dto.fullName.trim();
          if (dto.isActive !== undefined) changes.is_active = dto.isActive;
          if (dto.defaultLocationId !== undefined) changes.default_location_id = dto.defaultLocationId;
          if (dto.roleId !== undefined && dto.roleId !== before.roleId) {
            const role = await this.role(trx, dto.roleId);
            this.assertCanGive(actor, role);
            changes.role_id = role.id;
          }
          if (Object.keys(changes).length > 0) await trx.updateTable('users').set(changes).where('id', '=', id).execute();
          if (dto.branchIds !== undefined) await this.setBranches(trx, actor.organizationId, id, dto.branchIds);

          const [after] = await this.load(trx, id);
          const keys = ['fullName', 'roleName', 'isActive', 'defaultLocationId', 'branchIds'] as const;
          const changed = keys.filter((k) => JSON.stringify(before[k]) !== JSON.stringify(after![k]));
          if (changed.length > 0) {
            await this.events.record(trx, {
              type: EventTypes.UserUpdated,
              aggregateType: 'user',
              aggregateId: id,
              payload: {
                before: Object.fromEntries(changed.map((k) => [k, before[k]])),
                after: Object.fromEntries(changed.map((k) => [k, after![k]])),
              },
            });
          }
          // Deactivating signs them out everywhere, not just when their token expires.
          if (dto.isActive === false) {
            await trx.updateTable('auth_sessions').set({ revoked_at: new Date() }).where('user_id', '=', id).where('revoked_at', 'is', null).execute();
          }
          return after!;
        }),
      );
    } catch (err) {
      if (pgErrorCode(err) === PG_CHECK_VIOLATION && String((err as Error).message).includes('owner')) {
        throw new ConflictException('The business must keep at least one active owner');
      }
      throw err;
    } finally {
      this.access.invalidateUser(actor.organizationId, id);
    }
  }

  /** Staff set their own PIN; anyone with staff.manage can reset it for staff they may manage. */
  async setPin(actor: AuthContext, userId: string, pin: string): Promise<void> {
    const pinHash = await this.passwords.hash(pin);
    await this.tenantDb.transaction(async (trx) => {
      const target = await trx.selectFrom('users').select(['id']).where('id', '=', userId).forUpdate().executeTakeFirst();
      if (!target) throw new NotFoundException('User not found');
      if (target.id !== actor.userId) await this.assertCanManage(actor, userId);
      await trx.updateTable('users').set({ pin_hash: pinHash, pin_failed_attempts: 0, pin_locked_until: null }).where('id', '=', userId).execute();
      await this.events.record(trx, {
        type: EventTypes.UserPinChanged,
        aggregateType: 'user',
        aggregateId: userId,
        payload: { selfService: target.id === actor.userId },
      });
    });
  }

  // ─── Internals ─────────────────────────────────────────────────────────────────

  private async role(trx: Trx, roleId?: string, kind?: string) {
    const role = await trx
      .selectFrom('roles')
      .select(['id', 'name', 'kind', 'permissions', 'is_active'])
      .$if(!!roleId, (qb) => qb.where('id', '=', roleId!))
      .$if(!roleId, (qb) => qb.where('kind', '=', (kind ?? 'cashier') as 'cashier'))
      .executeTakeFirst();
    if (!role) throw new BadRequestException('Unknown role');
    if (!role.is_active) throw new BadRequestException('That role has been deactivated');
    return role;
  }

  private assertCanGive(actor: AuthContext, role: { name: string; kind: string; permissions: string[] }): void {
    if (!covers(actor.permissions, effectivePermissions(role.kind, role.permissions))) {
      throw new ForbiddenException(`You can't give the ${role.name} role: it can do things your own role can't`);
    }
  }

  private async assertCanManage(actor: AuthContext, userId: string): Promise<void> {
    const target = await this.access.forUser(actor.organizationId, userId);
    if (!target) throw new NotFoundException('Staff member not found');
    if (!actor.permissions.has('staff.manage') || !covers(actor.permissions, target.permissions)) {
      throw new ForbiddenException(`You can't manage someone with the ${target.roleName} role`);
    }
  }

  private async setBranches(trx: Trx, organizationId: string, userId: string, branchIds: string[]): Promise<void> {
    await trx.deleteFrom('user_branches').where('user_id', '=', userId).execute();
    if (branchIds.length > 0) {
      await trx.insertInto('user_branches').values(branchIds.map((location_id) => ({ organization_id: organizationId, user_id: userId, location_id }))).execute();
    }
  }

  private async load(trx: Trx, id?: string): Promise<UserDto[]> {
    const rows = await trx
      .selectFrom('users as u')
      .innerJoin('roles as r', 'r.id', 'u.role_id')
      .select([
        'u.id',
        'u.full_name',
        'u.email',
        'u.phone',
        'u.role',
        'u.role_id',
        'r.name as role_name',
        'u.default_location_id',
        'u.is_active',
        'u.password_hash',
        'u.pin_hash',
        'u.created_at',
      ])
      .$if(!!id, (qb) => qb.where('u.id', '=', id!))
      .orderBy('u.created_at')
      .execute();
    const branches = await trx.selectFrom('user_branches').select(['user_id', 'location_id']).$if(!!id, (qb) => qb.where('user_id', '=', id!)).execute();
    return rows.map((u) => ({
      id: u.id,
      fullName: u.full_name,
      email: u.email,
      phone: u.phone,
      role: u.role,
      roleId: u.role_id,
      roleName: u.role_name,
      defaultLocationId: u.default_location_id,
      branchIds: branches.filter((b) => b.user_id === u.id).map((b) => b.location_id),
      isActive: u.is_active,
      hasPassword: u.password_hash !== null,
      hasPin: u.pin_hash !== null,
      createdAt: u.created_at,
    }));
  }

  private async friendly<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      const code = pgErrorCode(err);
      if (code === PG_UNIQUE_VIOLATION) throw new ConflictException('That email or phone number is already used to sign in');
      if (code === PG_FOREIGN_KEY_VIOLATION) throw new BadRequestException('Unknown branch');
      throw err;
    }
  }
}
