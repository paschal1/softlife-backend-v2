import { ForbiddenException, Injectable, UnauthorizedException } from '@nestjs/common';
import type { Permission } from '../common/permissions';
import { TenantDatabase } from '../database/tenant-database.service';
import { APPROVAL_ACTIONS, canApprove, type ApprovalAction } from '../modules/approvals/approval-rules';
import type { AuthContext } from './auth.types';
import { PermissionsCache } from './permissions-cache.service';
import { PIN_LOCK_MINUTES, PinVerifier } from './pin-verifier.service';

export interface ManagerApprovalInput {
  userId: string;
  pin: string;
}

export interface VerifiedApprover {
  approverId: string;
  approverName: string;
  permissions: ReadonlySet<Permission>;
}

/**
 * "Call a manager": someone allowed to approve enters their PIN on this device. Runs in its own
 * committed transaction so wrong PINs count toward that person's lockout.
 */
@Injectable()
export class ManagerApproval {
  constructor(
    private readonly tenantDb: TenantDatabase,
    private readonly pins: PinVerifier,
    private readonly access: PermissionsCache,
  ) {}

  /**
   * Checks the PIN and that the approver may approve every one of `actions`
   * (approvals.give plus each action's permission).
   */
  async verify(auth: AuthContext, approval: ManagerApprovalInput, actions: ApprovalAction[]): Promise<VerifiedApprover> {
    if (approval.userId === auth.userId) throw new ForbiddenException('Someone else must approve this');
    const approver = await this.access.forUser(auth.organizationId, approval.userId);
    if (!approver?.isActive) throw new ForbiddenException('That approver is not an active member of staff');
    const cannot = actions.filter((a) => !canApprove(approver.permissions, a));
    if (cannot.length > 0) {
      throw new ForbiddenException({
        statusCode: 403,
        error: 'APPROVER_NOT_ALLOWED',
        message: `That person can't approve: ${cannot.map((a) => APPROVAL_ACTIONS[a].label.toLowerCase()).join(', ')}`,
      });
    }

    const outcome = await this.tenantDb.forOrganization(auth.organizationId, (trx) =>
      this.pins.check(trx, {
        organizationId: auth.organizationId,
        userId: approval.userId,
        pin: approval.pin,
        attemptedBy: auth.userId,
        locationId: auth.locationId,
      }),
    );
    if (!outcome.ok) {
      throw new UnauthorizedException(
        outcome.reason === 'locked' ? `That PIN is locked for ${PIN_LOCK_MINUTES} minutes after too many wrong attempts` : 'Incorrect PIN',
      );
    }
    return { approverId: outcome.user.id, approverName: outcome.user.full_name, permissions: approver.permissions };
  }
}
