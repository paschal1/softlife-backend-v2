import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import type { Transaction, Updateable } from 'kysely';
import { PG_UNIQUE_VIOLATION, pgErrorCode } from '../../common/db/pg-errors';
import { uuidv7 } from '../../common/ids/uuidv7';
import { normalizePhone } from '../../common/phone';
import { RequestContext } from '../../common/context/request-context';
import { TenantDatabase } from '../../database/tenant-database.service';
import { EventPublisher } from '../../events/event-publisher.service';
import { EventTypes } from '../../events/event-types';
import type { AuthContext } from '../../auth/auth.types';
import type { DB, LocationsTable } from '../../database/database.types';
import { hoursError } from '../settings/hours';
import type { CreateLocationDto, LocationDto, LocationHoursDto, SetHoursDto, UpdateLocationDto } from './dto/locations.dto';

/**
 * The reference pattern for every module:
 *   1. All reads/writes go through tenantDb.transaction() — RLS does the tenant filtering.
 *   2. Every state change records its domain event in the SAME transaction.
 *   3. No module calls another module's service to react to a change — it subscribes to the event.
 */
const COLUMNS = ['id', 'name', 'address', 'phone', 'is_active as isActive', 'late_close_buffer_minutes as lateCloseBufferMinutes', 'created_at as createdAt'] as const;

@Injectable()
export class LocationsService {
  constructor(
    private readonly tenantDb: TenantDatabase,
    private readonly events: EventPublisher,
  ) {}

  list(): Promise<LocationDto[]> {
    return this.tenantDb.transaction((trx) =>
      trx
        .selectFrom('locations')
        .select(COLUMNS)
        .orderBy('created_at')
        .execute(),
    );
  }

  async create(dto: CreateLocationDto): Promise<LocationDto> {
    const { organizationId } = RequestContext.require();
    const id = uuidv7();
    try {
      return await this.tenantDb.transaction(async (trx) => {
        const { country_code } = await trx.selectFrom('organizations').select('country_code').executeTakeFirstOrThrow();
        const phone = dto.phone ? normalizePhone(dto.phone, country_code) : null;
        if (dto.phone && !phone) throw new BadRequestException('That phone number is not valid');
        const values = { name: dto.name.trim(), address: dto.address?.trim() || null, phone };
        const location = await trx
          .insertInto('locations')
          .values({ id, organization_id: organizationId, ...values })
          .returning(COLUMNS)
          .executeTakeFirstOrThrow();

        await this.events.record(trx, {
          type: EventTypes.LocationCreated,
          aggregateType: 'location',
          aggregateId: id,
          locationId: id,
          payload: { after: values },
        });
        return location;
      });
    } catch (err) {
      if (pgErrorCode(err) === PG_UNIQUE_VIOLATION) {
        throw new ConflictException('A branch with this name already exists');
      }
      throw err;
    }
  }

  async update(auth: AuthContext, id: string, dto: UpdateLocationDto): Promise<LocationDto> {
    try {
      return await this.tenantDb.transaction(async (trx) => {
        const current = await trx.selectFrom('locations').selectAll().where('id', '=', id).forUpdate().executeTakeFirst();
        if (!current) throw new NotFoundException('Branch not found');

        const next: Updateable<LocationsTable> = {};
        if (dto.name !== undefined) next.name = dto.name.trim();
        if (dto.address !== undefined) next.address = dto.address?.trim() || null;
        if (dto.lateCloseBufferMinutes !== undefined) next.late_close_buffer_minutes = dto.lateCloseBufferMinutes;
        if (dto.phone !== undefined) {
          const { country_code } = await trx.selectFrom('organizations').select('country_code').executeTakeFirstOrThrow();
          next.phone = dto.phone === null ? null : normalizePhone(dto.phone, country_code);
          if (dto.phone !== null && !next.phone) throw new BadRequestException('That phone number is not valid');
        }
        if (dto.isActive === false && current.is_active) await this.assertCanDeactivate(trx, id);
        if (dto.isActive !== undefined) next.is_active = dto.isActive;

        const before: Record<string, unknown> = {};
        const after: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(next)) {
          if ((current as Record<string, unknown>)[k] === v) continue;
          before[k] = (current as Record<string, unknown>)[k];
          after[k] = v;
        }
        if (Object.keys(after).length > 0) {
          await trx.updateTable('locations').set(next).where('id', '=', id).execute();
          await this.events.record(trx, {
            type: EventTypes.LocationUpdated,
            aggregateType: 'location',
            aggregateId: id,
            locationId: id,
            payload: { name: current.name, before, after },
          });
        }
        return trx.selectFrom('locations').select(COLUMNS).where('id', '=', id).executeTakeFirstOrThrow();
      });
    } catch (err) {
      if (pgErrorCode(err) === PG_UNIQUE_VIOLATION) throw new ConflictException('A branch with this name already exists');
      throw err;
    }
  }

  async hours(id: string): Promise<LocationHoursDto> {
    return this.tenantDb.transaction((trx) => this.loadHours(trx, id));
  }

  /** Replaces the whole week. Days not sent are closed. */
  async setHours(auth: AuthContext, id: string, dto: SetHoursDto): Promise<LocationHoursDto> {
    const problem = hoursError(dto.days);
    if (problem) throw new BadRequestException(problem);

    return this.tenantDb.transaction(async (trx) => {
      const before = await this.loadHours(trx, id);
      await trx.deleteFrom('location_hours').where('location_id', '=', id).execute();
      if (dto.days.length > 0) {
        await trx
          .insertInto('location_hours')
          .values(dto.days.map((d) => ({ organization_id: auth.organizationId, location_id: id, weekday: d.weekday, opens_at: d.opensAt, closes_at: d.closesAt })))
          .execute();
      }
      const after = await this.loadHours(trx, id);
      await this.events.record(trx, {
        type: EventTypes.LocationHoursUpdated,
        aggregateType: 'location',
        aggregateId: id,
        locationId: id,
        payload: { before: { days: before.days.map(show) }, after: { days: after.days.map(show) } },
      });
      return after;
    });
  }

  private async loadHours(trx: Transaction<DB>, id: string): Promise<LocationHoursDto> {
    const location = await trx.selectFrom('locations').select(['id', 'late_close_buffer_minutes']).where('id', '=', id).executeTakeFirst();
    if (!location) throw new NotFoundException('Branch not found');
    const days = await trx.selectFrom('location_hours').selectAll().where('location_id', '=', id).orderBy('weekday').execute();
    return {
      locationId: id,
      lateCloseBufferMinutes: location.late_close_buffer_minutes,
      days: days.map((d) => ({ weekday: d.weekday, opensAt: d.opens_at.slice(0, 5), closesAt: d.closes_at.slice(0, 5) })),
    };
  }

  private async assertCanDeactivate(trx: Transaction<DB>, id: string): Promise<void> {
    const open = await trx
      .selectFrom('register_sessions as s')
      .innerJoin('registers as r', 'r.id', 's.register_id')
      .innerJoin('users as u', 'u.id', 's.user_id')
      .select(['r.name', 'u.full_name'])
      .where('s.location_id', '=', id)
      .where('s.status', '=', 'open')
      .executeTakeFirst();
    if (open) throw new ConflictException(`${open.name} is open by ${open.full_name}. Close every till at this branch first.`);
    const others = await trx.selectFrom('locations').select('id').where('is_active', '=', true).where('id', '<>', id).executeTakeFirst();
    if (!others) throw new ConflictException('This is the only active branch. Add or reactivate another branch first.');
  }
}

const DAY = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const show = (d: { weekday: number; opensAt: string; closesAt: string }) => `${DAY[d.weekday]} ${d.opensAt}–${d.closesAt}`;
