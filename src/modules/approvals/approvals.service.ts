import { BadRequestException, Injectable } from '@nestjs/common';
import type { AuthContext } from '../../auth/auth.types';
import { ManagerApproval } from '../../auth/manager-approval.service';
import { uuidv7 } from '../../common/ids/uuidv7';
import { TenantDatabase } from '../../database/tenant-database.service';
import { EventPublisher } from '../../events/event-publisher.service';
import { EventTypes } from '../../events/event-types';
import { OrgPolicies } from '../settings/org-policies.service';
import { APPROVAL_ACTION_KEYS, APPROVAL_ACTIONS, approvalRules, type ApprovalAction } from './approval-rules';
import type { ApprovalDto, ApprovalRuleDto, CreateApprovalDto, UpdateApprovalRulesDto } from './dto/approvals.dto';

export const APPROVAL_VALID_MINUTES = 30;

@Injectable()
export class ApprovalsService {
  constructor(
    private readonly tenantDb: TenantDatabase,
    private readonly manager: ManagerApproval,
    private readonly events: EventPublisher,
    private readonly policies: OrgPolicies,
  ) {}

  /** A manager's PIN, given at the till for an action the till carries out itself. */
  async grant(auth: AuthContext, dto: CreateApprovalDto): Promise<ApprovalDto> {
    const approver = await this.manager.verify(auth, dto.managerApproval, [dto.action]);
    const id = uuidv7();
    await this.tenantDb.transaction(async (trx) => {
      await trx
        .insertInto('approvals')
        .values({ id, organization_id: auth.organizationId, action: dto.action, requested_by: auth.userId, approver_id: approver.approverId, context: JSON.stringify(dto.context ?? {}) })
        .execute();
      await this.events.record(trx, {
        type: EventTypes.ApprovalGranted,
        aggregateType: 'approval',
        aggregateId: id,
        payload: { action: dto.action, requestedBy: auth.userId, approvedBy: approver.approverId, context: dto.context ?? {} },
      });
    });
    return {
      approvalId: id,
      action: dto.action,
      approverId: approver.approverId,
      approverName: approver.approverName,
      expiresAt: new Date(Date.now() + APPROVAL_VALID_MINUTES * 60_000),
    };
  }

  async rules(): Promise<ApprovalRuleDto[]> {
    const org = await this.tenantDb.transaction((trx) => trx.selectFrom('organizations').select('approval_rules').executeTakeFirstOrThrow());
    return toDtos(approvalRules(org.approval_rules));
  }

  async updateRules(auth: AuthContext, dto: UpdateApprovalRulesDto): Promise<ApprovalRuleDto[]> {
    const unknown = Object.keys(dto.rules).filter((k) => !(APPROVAL_ACTION_KEYS as string[]).includes(k));
    if (unknown.length) throw new BadRequestException(`Unknown actions: ${unknown.join(', ')}`);
    try {
      return await this.tenantDb.transaction(async (trx) => {
        const org = await trx.selectFrom('organizations').select('approval_rules').executeTakeFirstOrThrow();
        const before = approvalRules(org.approval_rules);
        const merged = structuredClone(before);
        for (const [action, change] of Object.entries(dto.rules) as [ApprovalAction, { enabled?: boolean; above?: number | null }][]) {
          if (change.enabled !== undefined) merged[action].enabled = change.enabled;
          if (change.above !== undefined) merged[action].above = change.above;
        }
        const after = approvalRules(merged); // re-applies what can't be switched off
        await trx.updateTable('organizations').set({ approval_rules: JSON.stringify(after) }).execute();
        const changed = APPROVAL_ACTION_KEYS.filter((a) => JSON.stringify(before[a]) !== JSON.stringify(after[a]));
        if (changed.length) {
          await this.events.record(trx, {
            type: EventTypes.OrganizationSettingsUpdated,
            aggregateType: 'organization',
            aggregateId: auth.organizationId,
            payload: {
              section: 'approval_rules',
              before: Object.fromEntries(changed.map((a) => [a, before[a]])),
              after: Object.fromEntries(changed.map((a) => [a, after[a]])),
            },
          });
        }
        return toDtos(after);
      });
    } finally {
      this.policies.invalidate(auth.organizationId);
    }
  }
}

function toDtos(rules: ReturnType<typeof approvalRules>): ApprovalRuleDto[] {
  return APPROVAL_ACTION_KEYS.map((action) => ({
    action,
    label: APPROVAL_ACTIONS[action].label,
    permission: APPROVAL_ACTIONS[action].permission,
    configurable: APPROVAL_ACTIONS[action].configurable,
    threshold: APPROVAL_ACTIONS[action].threshold,
    enabled: rules[action].enabled,
    above: rules[action].above,
  }));
}
