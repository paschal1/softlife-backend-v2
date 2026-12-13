import { HttpException, HttpStatus, Injectable } from '@nestjs/common';
import type { AuthContext } from '../../auth/auth.types';
import { ManagerApproval, type ManagerApprovalInput } from '../../auth/manager-approval.service';
import { OrgPolicies } from '../settings/org-policies.service';
import { APPROVAL_ACTIONS, needsApproval, type ApprovalAction, type ApprovalContext } from './approval-rules';

/** The 409 every till understands: ask a manager for their PIN, then resend with managerApproval. */
export function approvalRequired(actions: ApprovalAction[], extra: Record<string, unknown> = {}): HttpException {
  return new HttpException(
    {
      statusCode: HttpStatus.CONFLICT,
      error: 'MANAGER_APPROVAL_REQUIRED',
      message: `This needs a manager's approval: ${actions.map((a) => APPROVAL_ACTIONS[a].label.toLowerCase()).join(', ')}. Ask them to enter their PIN, then resend with managerApproval.`,
      reasons: actions,
      ...extra,
    },
    HttpStatus.CONFLICT,
  );
}

/** Applies the business's approval rules (Settings > Approval rules) to one action. */
@Injectable()
export class ApprovalPolicy {
  constructor(
    private readonly policies: OrgPolicies,
    private readonly manager: ManagerApproval,
  ) {}

  async needs(auth: AuthContext, action: ApprovalAction, context: ApprovalContext = {}): Promise<boolean> {
    const { approvalRules } = await this.policies.get(auth.organizationId);
    return needsApproval(auth.permissions, action, approvalRules, context);
  }

  /**
   * Returns the approver's id when approval was needed and given, null when not needed.
   * Throws MANAGER_APPROVAL_REQUIRED when needed and not given.
   */
  async require(auth: AuthContext, action: ApprovalAction, approval: ManagerApprovalInput | undefined, context: ApprovalContext = {}): Promise<string | null> {
    if (!(await this.needs(auth, action, context))) return null;
    if (!approval) throw approvalRequired([action]);
    return (await this.manager.verify(auth, approval, [action])).approverId;
  }
}
