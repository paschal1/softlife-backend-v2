import { Injectable } from '@nestjs/common';
import type { AuthContext } from '../../auth/auth.types';
import { TenantDatabase } from '../../database/tenant-database.service';
import { EventPublisher } from '../../events/event-publisher.service';
import { EventTypes } from '../../events/event-types';
import { ApprovalPolicy } from './approval-policy.service';
import { APPROVAL_VALID_MINUTES } from './approvals.service';
import type { CartEventDto, CartEventResultDto } from './dto/approvals.dto';

/**
 * Items removed from a sale, or whole sales cleared, at the till. These happen on the device, so
 * they are facts to record, never to refuse: an unapproved one (when the rules wanted approval,
 * or any cleared sale with value) alerts the owner. This is the "voided cart" defence.
 */
@Injectable()
export class CartEventsService {
  constructor(
    private readonly tenantDb: TenantDatabase,
    private readonly approvals: ApprovalPolicy,
    private readonly events: EventPublisher,
  ) {}

  async record(auth: AuthContext, dto: CartEventDto): Promise<CartEventResultDto> {
    const action = dto.type === 'item_removed' ? 'remove_item' : 'clear_sale';
    const approvalRequired = await this.approvals.needs(auth, action);
    const occurredAt = dto.occurredAt ? new Date(dto.occurredAt) : new Date();

    return this.tenantDb.transaction(async (trx) => {
      const existing = await trx.selectFrom('cart_events').select(['id', 'approval_required', 'approved']).where('id', '=', dto.id).executeTakeFirst();
      if (existing) return { id: existing.id, approvalRequired: existing.approval_required, approved: existing.approved };

      // A valid approval: for this action, asked for by this person, recently.
      const approval = dto.approvalId
        ? await trx.selectFrom('approvals').select(['id', 'action', 'requested_by', 'approver_id', 'created_at']).where('id', '=', dto.approvalId).executeTakeFirst()
        : undefined;
      const approved =
        !!approval &&
        approval.action === action &&
        approval.requested_by === auth.userId &&
        Math.abs(occurredAt.getTime() - approval.created_at.getTime()) <= APPROVAL_VALID_MINUTES * 60_000;

      await trx
        .insertInto('cart_events')
        .values({
          id: dto.id,
          organization_id: auth.organizationId,
          type: dto.type,
          actor_id: auth.userId,
          register_session_id: dto.registerSessionId ?? null,
          value_kobo: dto.valueMinor,
          items: JSON.stringify(dto.items ?? []),
          approval_id: approved ? approval!.id : null,
          approval_required: approvalRequired,
          approved,
          occurred_at: occurredAt,
        })
        .execute();

      await this.events.record(trx, {
        type: dto.type === 'item_removed' ? EventTypes.CartItemRemoved : EventTypes.CartSaleCleared,
        aggregateType: 'cart_event',
        aggregateId: dto.id,
        occurredAt,
        payload: {
          valueMinor: dto.valueMinor,
          items: (dto.items ?? []).map((i) => ({ productId: i.productId, quantity: i.quantity })),
          registerSessionId: dto.registerSessionId ?? null,
          approvalRequired,
          approved,
          approvedBy: approved ? approval!.approver_id : null,
        },
      });
      return { id: dto.id, approvalRequired, approved };
    });
  }
}
