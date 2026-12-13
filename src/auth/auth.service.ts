import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { Kysely, sql, type Transaction } from 'kysely';
import { timingSafeEqual } from 'node:crypto';
import { PG_UNIQUE_VIOLATION, pgErrorCode } from '../common/db/pg-errors';
import { isUuid, uuidv7 } from '../common/ids/uuidv7';
import { normalizePhone } from '../common/phone';
import { resolveRegion } from '../common/regions';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../config/env';
import { SYSTEM_DB } from '../database/database.tokens';
import type { DB } from '../database/database.types';
import { TenantDatabase } from '../database/tenant-database.service';
import { EventPublisher } from '../events/event-publisher.service';
import { EventTypes } from '../events/event-types';
import type { AuthContext, AuthTokens, DeviceSession } from './auth.types';
import type { ChangePasswordDto, ChangePinDto, LoginDto, PinLoginDto, SignupDto } from './dto/auth.dto';
import { PasswordHasher } from './password-hasher.service';
import { PIN_LOCK_MINUTES, PinVerifier } from './pin-verifier.service';
import { hashRefreshSecret, SessionService } from './session.service';


@Injectable()
export class AuthService {
  constructor(
    private readonly tenantDb: TenantDatabase,
    @Inject(SYSTEM_DB) private readonly systemDb: Kysely<DB>,
    private readonly passwords: PasswordHasher,
    private readonly sessions: SessionService,
    private readonly events: EventPublisher,
    private readonly pins: PinVerifier,
    private readonly config: ConfigService<Env, true>,
  ) {}

  /** Creates the organization, its first branch and the owner account in one transaction. */
  async signup(dto: SignupDto, userAgent?: string): Promise<AuthTokens> {
    if (!dto.email && !dto.phone) {
      throw new BadRequestException('Provide an email address or phone number to sign in with');
    }

    const organizationId = uuidv7();
    const locationId = uuidv7();
    const userId = uuidv7();
    const email = dto.email?.trim().toLowerCase() ?? null;
    const region = resolveRegion(dto.countryCode ?? this.config.get('DEFAULT_COUNTRY', { infer: true }), dto.currency, dto.timezone);
    const phone = dto.phone ? normalizePhone(dto.phone, region.countryCode) : null;
    if (dto.phone && !phone) throw new BadRequestException('That phone number is not valid');
    const passwordHash = await this.passwords.hash(dto.password);
    const businessName = dto.businessName.trim();
    const locationName = dto.locationName?.trim() || 'Main Branch';
    const fullName = dto.fullName.trim();

    try {
      const tokens = await this.tenantDb.forOrganization(organizationId, async (trx) => {
        await trx
          .insertInto('organizations')
          .values({ id: organizationId, name: businessName, country_code: region.countryCode, currency: region.currency, timezone: region.timezone })
          .execute();
        await trx
          .insertInto('locations')
          .values({ id: locationId, organization_id: organizationId, name: locationName, address: null, phone: null })
          .execute();
        await trx
          .insertInto('users')
          .values({
            id: userId,
            organization_id: organizationId,
            full_name: fullName,
            email,
            phone,
            role: 'owner',
            password_hash: passwordHash,
            pin_hash: null,
            default_location_id: locationId,
          })
          .execute();

        const meta = { organizationId, actorId: userId, locationId };
        await this.events.record(trx, {
          ...meta,
          type: EventTypes.OrganizationCreated,
          aggregateType: 'organization',
          aggregateId: organizationId,
          payload: { after: { name: businessName, countryCode: region.countryCode, currency: region.currency, timezone: region.timezone } },
        });
        await this.events.record(trx, {
          ...meta,
          type: EventTypes.LocationCreated,
          aggregateType: 'location',
          aggregateId: locationId,
          payload: { after: { name: locationName } },
        });
        await this.events.record(trx, {
          ...meta,
          type: EventTypes.UserCreated,
          aggregateType: 'user',
          aggregateId: userId,
          payload: { after: { fullName, role: 'owner', email, phone } },
        });

        return this.sessions.issue(
          trx,
          { id: userId, organization_id: organizationId, full_name: fullName, role: 'owner', default_location_id: locationId },
          'password',
          undefined,
          userAgent,
        );
      });
      return stripSessionId(tokens);
    } catch (err) {
      if (pgErrorCode(err) === PG_UNIQUE_VIOLATION) {
        throw new ConflictException('An account with this email or phone number already exists');
      }
      throw err;
    }
  }

  /** Back-office login with email or phone + password. */
  async login(dto: LoginDto, userAgent?: string): Promise<AuthTokens> {
    const identifier = dto.identifier.trim();
    const byEmail = identifier.includes('@');
    // A number that can't be parsed simply won't match anyone (no hint about which part was wrong).
    const phone = byEmail ? null : (normalizePhone(identifier, dto.countryCode ?? this.config.get('DEFAULT_COUNTRY', { infer: true })) ?? '');

    // Pre-tenant lookup: the one legitimate use of the system connection in request handling.
    const user = await this.systemDb
      .selectFrom('users')
      .innerJoin('organizations', 'organizations.id', 'users.organization_id')
      .select([
        'users.id',
        'users.organization_id',
        'users.full_name',
        'users.role',
        'users.default_location_id',
        'users.password_hash',
      ])
      .where('users.is_active', '=', true)
      .where('users.password_hash', 'is not', null)
      .where('organizations.status', '=', 'active')
      .where((eb) =>
        byEmail
          ? eb(eb.fn<string>('lower', [eb.ref('users.email')]), '=', identifier.toLowerCase())
          : eb('users.phone', '=', phone!),
      )
      .executeTakeFirst();

    const valid = user?.password_hash
      ? await this.passwords.verify(user.password_hash, dto.password)
      : await this.passwords.verifyAgainstDummy(dto.password);
    if (!user || !valid) throw new UnauthorizedException('Incorrect email/phone or password');

    const tokens = await this.systemDb.transaction().execute(async (trx) => {
      await trx.updateTable('users').set({ last_login_at: sql`now()` }).where('id', '=', user.id).execute();
      return this.sessions.issue(trx, user, 'password', undefined, userAgent);
    });
    return stripSessionId(tokens);
  }

  /**
   * Fast staff hand-off on a till that is already signed in to the organization.
   * The caller's token proves the device belongs to this organization; the PIN
   * proves which staff member is now at the register.
   */
  async pinLogin(device: AuthContext, dto: PinLoginDto, userAgent?: string): Promise<AuthTokens> {
    type Outcome = { ok: true; tokens: AuthTokens } | { ok: false; reason: 'invalid' | 'locked' };

    // Failed attempts must be COMMITTED before we reject, so the transaction returns
    // an outcome and the exception is thrown after it closes.
    const outcome = await this.tenantDb.forOrganization(device.organizationId, async (trx): Promise<Outcome> => {
      const check = await this.pins.check(trx, {
        organizationId: device.organizationId,
        userId: dto.userId,
        pin: dto.pin,
        attemptedBy: device.userId,
        locationId: device.locationId,
      });
      if (!check.ok) return check;

      await trx.updateTable('users').set({ last_login_at: sql`now()` }).where('id', '=', check.user.id).execute();
      return { ok: true, tokens: stripSessionId(await this.sessions.issue(trx, check.user, 'pin', undefined, userAgent)) };
    });

    if (!outcome.ok) {
      throw new UnauthorizedException(
        outcome.reason === 'locked'
          ? `Too many wrong PIN attempts. Try again in ${PIN_LOCK_MINUTES} minutes or ask a manager to reset it.`
          : 'Incorrect PIN',
      );
    }
    return outcome.tokens;
  }

  /** Rotates a refresh token. Presenting an already-rotated token revokes the whole login. */
  async refresh(refreshToken: string, userAgent?: string): Promise<AuthTokens> {
    const [sessionId, secret] = refreshToken.split('.');
    if (!sessionId || !secret || !isUuid(sessionId)) throw new UnauthorizedException('Invalid refresh token');

    type Outcome = { ok: true; tokens: AuthTokens } | { ok: false; message: string };

    const outcome = await this.systemDb.transaction().execute(async (trx): Promise<Outcome> => {
      const session = await trx
        .selectFrom('auth_sessions')
        .selectAll()
        .where('id', '=', sessionId)
        .forUpdate()
        .executeTakeFirst();

      if (!session || !safeEqualHex(session.token_hash, hashRefreshSecret(secret))) {
        return { ok: false, message: 'Invalid refresh token' };
      }
      if (session.revoked_at) {
        // Reuse of a rotated token: someone else may hold this login. Kill every token in the family.
        await trx
          .updateTable('auth_sessions')
          .set({ revoked_at: sql`now()` })
          .where('family_id', '=', session.family_id)
          .where('revoked_at', 'is', null)
          .execute();
        return { ok: false, message: 'Session has been revoked. Please sign in again.' };
      }
      if (session.expires_at <= new Date()) return { ok: false, message: 'Session expired. Please sign in again.' };

      const user = await trx
        .selectFrom('users')
        .innerJoin('organizations', 'organizations.id', 'users.organization_id')
        .select(['users.id', 'users.organization_id', 'users.full_name', 'users.role', 'users.default_location_id'])
        .where('users.id', '=', session.user_id)
        .where('users.is_active', '=', true)
        .where('organizations.status', '=', 'active')
        .executeTakeFirst();
      if (!user) return { ok: false, message: 'Account is no longer active' };

      const tokens = await this.sessions.issue(trx, user, session.kind, session.family_id, userAgent ?? session.user_agent);
      await trx
        .updateTable('auth_sessions')
        .set({ revoked_at: sql`now()`, replaced_by: tokens.sessionId })
        .where('id', '=', session.id)
        .execute();
      return { ok: true, tokens: stripSessionId(tokens) };
    });

    if (!outcome.ok) throw new UnauthorizedException(outcome.message);
    return outcome.tokens;
  }

  /** Ends this login everywhere it was rotated to. Access tokens expire on their own (15 min). */
  async logout(auth: AuthContext): Promise<void> {
    await this.tenantDb.transaction(async (trx) => {
      const session = await trx
        .selectFrom('auth_sessions')
        .select('family_id')
        .where('id', '=', auth.sessionId)
        .executeTakeFirst();
      if (!session) return;
      await trx
        .updateTable('auth_sessions')
        .set({ revoked_at: sql`now()` })
        .where('family_id', '=', session.family_id)
        .where('revoked_at', 'is', null)
        .execute();
    });
  }

  // ─── Account security ─────────────────────────────────────────────────────────

  /** Changes the caller's password and signs out every other device. */
  async changePassword(auth: AuthContext, dto: ChangePasswordDto): Promise<void> {
    if (dto.newPassword === dto.currentPassword) throw new BadRequestException('The new password must be different');
    const newHash = await this.passwords.hash(dto.newPassword);
    await this.tenantDb.transaction(async (trx) => {
      const user = await trx.selectFrom('users').select(['password_hash']).where('id', '=', auth.userId).forUpdate().executeTakeFirstOrThrow();
      if (!user.password_hash || !(await this.passwords.verify(user.password_hash, dto.currentPassword))) {
        throw new UnauthorizedException('Current password is incorrect');
      }
      await trx.updateTable('users').set({ password_hash: newHash }).where('id', '=', auth.userId).execute();
      const revoked = await this.revokeFamilies(trx, auth, 'others');
      await this.events.record(trx, {
        type: EventTypes.PasswordChanged,
        aggregateType: 'user',
        aggregateId: auth.userId,
        payload: { otherDevicesSignedOut: revoked },
      });
    });
  }

  /**
   * Changes the caller's own PIN. If they already have one, the current PIN is required and
   * wrong guesses count toward the usual lockout (committed before refusing).
   */
  async changePin(auth: AuthContext, dto: ChangePinDto): Promise<void> {
    const newHash = await this.passwords.hash(dto.newPin);
    type Outcome = { ok: true } | { ok: false; message: string };
    const outcome = await this.tenantDb.transaction(async (trx): Promise<Outcome> => {
      const user = await trx.selectFrom('users').select('pin_hash').where('id', '=', auth.userId).executeTakeFirstOrThrow();
      if (user.pin_hash) {
        if (!dto.currentPin) return { ok: false, message: 'Enter your current PIN' };
        const check = await this.pins.check(trx, {
          organizationId: auth.organizationId,
          userId: auth.userId,
          pin: dto.currentPin,
          attemptedBy: auth.userId,
          locationId: auth.locationId,
        });
        if (!check.ok) {
          return { ok: false, message: check.reason === 'locked' ? `PIN locked for ${PIN_LOCK_MINUTES} minutes after too many wrong attempts` : 'Current PIN is incorrect' };
        }
      }
      await trx.updateTable('users').set({ pin_hash: newHash, pin_failed_attempts: 0, pin_locked_until: null }).where('id', '=', auth.userId).execute();
      await this.events.record(trx, { type: EventTypes.UserPinChanged, aggregateType: 'user', aggregateId: auth.userId, payload: { selfService: true } });
      return { ok: true };
    });
    if (!outcome.ok) throw new UnauthorizedException(outcome.message);
  }

  /** "Where I'm signed in": one entry per login, newest activity first. */
  async sessionsList(auth: AuthContext): Promise<DeviceSession[]> {
    return this.tenantDb.transaction(async (trx) => {
      const rows = await trx
        .selectFrom('auth_sessions as s')
        .select([
          's.id',
          's.family_id',
          's.kind',
          's.user_agent',
          's.created_at',
          (eb) => eb.selectFrom('auth_sessions as f').select((e) => e.fn.min('f.created_at').as('first')).whereRef('f.family_id', '=', 's.family_id').as('signed_in_at'),
        ])
        .where('s.user_id', '=', auth.userId)
        .where('s.revoked_at', 'is', null)
        .where('s.expires_at', '>', sql<Date>`now()`)
        .orderBy('s.created_at', 'desc')
        .execute();
      const currentFamily = await this.familyOf(trx, auth.sessionId);
      return rows.map((r) => ({
        id: r.id,
        kind: r.kind,
        device: r.user_agent,
        signedInAt: (r.signed_in_at as Date | null) ?? r.created_at,
        lastActiveAt: r.created_at,
        current: r.family_id === currentFamily,
      }));
    });
  }

  /** Signs out one login (all its rotated tokens). */
  async revokeSession(auth: AuthContext, sessionId: string): Promise<void> {
    await this.tenantDb.transaction(async (trx) => {
      const s = await trx.selectFrom('auth_sessions').select(['family_id', 'user_id']).where('id', '=', sessionId).executeTakeFirst();
      if (!s || s.user_id !== auth.userId) throw new NotFoundException('Session not found');
      await trx.updateTable('auth_sessions').set({ revoked_at: sql`now()` }).where('family_id', '=', s.family_id).where('revoked_at', 'is', null).execute();
      await this.events.record(trx, { type: EventTypes.SessionsRevoked, aggregateType: 'user', aggregateId: auth.userId, payload: { scope: 'one', count: 1 } });
    });
  }

  /** Signs out every device except this one. */
  async revokeOtherSessions(auth: AuthContext): Promise<{ signedOut: number }> {
    return this.tenantDb.transaction(async (trx) => {
      const count = await this.revokeFamilies(trx, auth, 'others');
      await this.events.record(trx, { type: EventTypes.SessionsRevoked, aggregateType: 'user', aggregateId: auth.userId, payload: { scope: 'others', count } });
      return { signedOut: count };
    });
  }

  private async familyOf(trx: Transaction<DB>, sessionId: string): Promise<string | null> {
    return (await trx.selectFrom('auth_sessions').select('family_id').where('id', '=', sessionId).executeTakeFirst())?.family_id ?? null;
  }

  private async revokeFamilies(trx: Transaction<DB>, auth: AuthContext, scope: 'others'): Promise<number> {
    const current = await this.familyOf(trx, auth.sessionId);
    const families = await trx
      .selectFrom('auth_sessions')
      .select('family_id')
      .distinct()
      .where('user_id', '=', auth.userId)
      .where('revoked_at', 'is', null)
      .$if(scope === 'others' && current !== null, (qb) => qb.where('family_id', '<>', current!))
      .execute();
    if (families.length === 0) return 0;
    await trx
      .updateTable('auth_sessions')
      .set({ revoked_at: sql`now()` })
      .where('family_id', 'in', families.map((f) => f.family_id))
      .where('revoked_at', 'is', null)
      .execute();
    return families.length;
  }

  async me(auth: AuthContext) {
    const user = await this.tenantDb.transaction((trx) =>
      trx
        .selectFrom('users')
        .select(['id', 'full_name', 'email', 'phone', 'role', 'default_location_id', 'organization_id'])
        .where('id', '=', auth.userId)
        .executeTakeFirst(),
    );
    if (!user) throw new NotFoundException();
    return {
      id: user.id,
      fullName: user.full_name,
      email: user.email,
      phone: user.phone,
      role: user.role,
      organizationId: user.organization_id,
      defaultLocationId: user.default_location_id,
    };
  }
}

function stripSessionId(tokens: AuthTokens & { sessionId: string }): AuthTokens {
  const { sessionId: _sessionId, ...rest } = tokens;
  return rest;
}

function safeEqualHex(a: string, b: string): boolean {
  const left = Buffer.from(a, 'hex');
  const right = Buffer.from(b, 'hex');
  return left.length === right.length && timingSafeEqual(left, right);
}
