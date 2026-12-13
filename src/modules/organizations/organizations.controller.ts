import { BadRequestException, Body, Controller, Get, NotFoundException, Patch } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Transaction } from 'kysely';
import { RequirePermission } from '../../auth/decorators/require-permission.decorator';
import type { DB, OrganizationsTable } from '../../database/database.types';
import type { Updateable } from 'kysely';
import { TenantDatabase } from '../../database/tenant-database.service';
import { EventPublisher } from '../../events/event-publisher.service';
import { EventTypes } from '../../events/event-types';
import type { AuthContext } from '../../auth/auth.types';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { OrgPolicies } from '../settings/org-policies.service';
import { OrganizationDto, UpdateOrganizationSettingsDto } from './dto/organizations.dto';

@ApiTags('Organization')
@ApiBearerAuth()
@Controller('organizations')
export class OrganizationsController {
  constructor(
    private readonly tenantDb: TenantDatabase,
    private readonly events: EventPublisher,
    private readonly policies: OrgPolicies,
  ) {}

  /** RLS means "select from organizations" can only ever return the caller's own. */
  @Get('current')
  @ApiOperation({ summary: "The caller's organization and settings" })
  @ApiOkResponse({ type: OrganizationDto })
  current(): Promise<OrganizationDto> {
    return this.tenantDb.transaction((trx) => this.load(trx));
  }

  @Patch('current/settings')
  @RequirePermission('settings.manage')
  @ApiOperation({
    summary: 'Update business settings',
    description: 'EOD variance alert threshold, credit limit mode (soft/hard), default credit limit, enabled order types, and daily digest hour. Send only what changes.',
  })
  @ApiOkResponse({ type: OrganizationDto })
  updateSettings(@CurrentUser() auth: AuthContext, @Body() dto: UpdateOrganizationSettingsDto): Promise<OrganizationDto> {
    const changes: Updateable<OrganizationsTable> = {};
    if (dto.eodVarianceAlertMinor !== undefined) changes.eod_variance_alert_kobo = dto.eodVarianceAlertMinor;
    if (dto.creditLimitMode !== undefined) changes.credit_limit_mode = dto.creditLimitMode;
    if (dto.defaultCreditLimitMinor !== undefined) changes.default_credit_limit_kobo = dto.defaultCreditLimitMinor;
    if (dto.enabledOrderTypes !== undefined) changes.enabled_order_types = dto.enabledOrderTypes;
    if (dto.dailyDigestHour !== undefined) changes.daily_digest_hour = dto.dailyDigestHour;
    if (dto.walletCashTopUps !== undefined) changes.wallet_cash_topups = dto.walletCashTopUps;
    if (dto.defaultCreditTermsDays !== undefined) changes.default_credit_terms_days = dto.defaultCreditTermsDays;
    if (Object.keys(changes).length === 0) throw new BadRequestException('No settings to change');

    return this.tenantDb
      .transaction(async (trx) => {
      const before = await this.load(trx);
      await trx.updateTable('organizations').set(changes).execute();
      const after = await this.load(trx);

      const keys = ['eodVarianceAlertMinor', 'creditLimitMode', 'defaultCreditLimitMinor', 'enabledOrderTypes', 'dailyDigestHour', 'walletCashTopUps', 'defaultCreditTermsDays'] as const;
      const changed = keys.filter((k) => JSON.stringify(before[k]) !== JSON.stringify(after[k]));
      if (changed.length > 0) {
        await this.events.record(trx, {
          type: EventTypes.OrganizationSettingsUpdated,
          aggregateType: 'organization',
          aggregateId: before.id,
          payload: {
            before: Object.fromEntries(changed.map((k) => [k, before[k]])),
            after: Object.fromEntries(changed.map((k) => [k, after[k]])),
          },
        });
      }
      return after;
    })
      .finally(() => this.policies.invalidate(auth.organizationId));
  }

  private async load(trx: Transaction<DB>): Promise<OrganizationDto> {
    const org = await trx
      .selectFrom('organizations')
      .select([
        'id',
        'name',
        'country_code as countryCode',
        'currency',
        'timezone',
        'enabled_modules as enabledModules',
        'status',
        'eod_variance_alert_kobo as eodVarianceAlertMinor',
        'credit_limit_mode as creditLimitMode',
        'default_credit_limit_kobo as defaultCreditLimitMinor',
        'enabled_order_types as enabledOrderTypes',
        'daily_digest_hour as dailyDigestHour',
        'wallet_cash_topups as walletCashTopUps',
        'default_credit_terms_days as defaultCreditTermsDays',
        'created_at as createdAt',
      ])
      .executeTakeFirst();
    if (!org) throw new NotFoundException();
    return org;
  }
}
