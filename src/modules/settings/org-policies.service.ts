import { Injectable } from '@nestjs/common';
import { MODULE_KEYS, type ModuleKey } from '../../common/modules';
import type { SalePaymentMethod } from '../../database/database.types';
import { TenantDatabase } from '../../database/tenant-database.service';
import { approvalRules, type ApprovalRules } from '../approvals/approval-rules';
import { requiredFields, type RequiredFields } from './policies';

export interface OrgPolicy {
  currency: string;
  countryCode: string;
  modules: ReadonlySet<ModuleKey>;
  paymentMethods: ReadonlySet<SalePaymentMethod>;
  walletCashTopUps: boolean;
  required: RequiredFields;
  approvalRules: ApprovalRules;
}

const TTL_MS = 30_000;

/**
 * The settings every request may need to obey, read once and cached briefly per business.
 * Changes made through Settings invalidate the cache immediately in this process; other API
 * instances pick them up within 30 seconds.
 */
@Injectable()
export class OrgPolicies {
  private readonly cache = new Map<string, { value: OrgPolicy; expires: number }>();

  constructor(private readonly tenantDb: TenantDatabase) {}

  async get(organizationId: string): Promise<OrgPolicy> {
    const hit = this.cache.get(organizationId);
    if (hit && hit.expires > Date.now()) return hit.value;

    const org = await this.tenantDb.forOrganization(organizationId, (trx) =>
      trx
        .selectFrom('organizations')
        .select(['currency', 'country_code', 'enabled_modules', 'enabled_payment_methods', 'wallet_cash_topups', 'required_fields', 'approval_rules'])
        .executeTakeFirstOrThrow(),
    );
    const value: OrgPolicy = {
      currency: org.currency,
      countryCode: org.country_code,
      modules: new Set(org.enabled_modules.filter((m): m is ModuleKey => (MODULE_KEYS as readonly string[]).includes(m))),
      paymentMethods: new Set(org.enabled_payment_methods),
      walletCashTopUps: org.wallet_cash_topups,
      required: requiredFields(org.required_fields),
      approvalRules: approvalRules(org.approval_rules),
    };
    this.cache.set(organizationId, { value, expires: Date.now() + TTL_MS });
    return value;
  }

  invalidate(organizationId: string): void {
    this.cache.delete(organizationId);
  }
}
