import { ForbiddenException, Injectable } from '@nestjs/common';
import type { AuthContext } from '../../auth/auth.types';
import { ManagerApproval, type ManagerApprovalInput } from '../../auth/manager-approval.service';
import { ApprovalPolicy } from './approval-policy.service';
import { APPROVAL_ACTIONS, canApprove, type ApprovalAction, type ApprovalContext } from './approval-rules';

/**
 * "Submit now, approve later" for back-office documents (receipts, counts, transfers, purchase
 * orders). At submission: post straight away when the rules don't require approval, or when a
 * manager enters their PIN on the spot; otherwise the document waits in the approval queue.
 */
@Injectable()
export class DocumentApproval {
  constructor(
    private readonly policy: ApprovalPolicy,
    private readonly manager: ManagerApproval,
  ) {}

  async atSubmit(
    auth: AuthContext,
    action: ApprovalAction,
    pin: ManagerApprovalInput | undefined,
    context: ApprovalContext = {},
  ): Promise<{ post: boolean; approvedBy: string | null }> {
    if (!(await this.policy.needs(auth, action, context))) return { post: true, approvedBy: null };
    if (pin) return { post: true, approvedBy: (await this.manager.verify(auth, pin, [action])).approverId };
    return { post: false, approvedBy: null };
  }

  /** The person deciding from the queue may approve this action, and didn't submit it. */
  assertCanDecide(auth: AuthContext, action: ApprovalAction, submittedBy: string): void {
    if (submittedBy === auth.userId) throw new ForbiddenException('Someone else must approve what you submitted');
    if (!canApprove(auth.permissions, action)) {
      throw new ForbiddenException(`Your role can't approve: ${APPROVAL_ACTIONS[action].label.toLowerCase()}`);
    }
  }

  canDecide(auth: AuthContext, action: ApprovalAction, submittedBy: string): boolean {
    return submittedBy !== auth.userId && canApprove(auth.permissions, action);
  }
}
