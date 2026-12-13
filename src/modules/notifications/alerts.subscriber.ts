import { Injectable } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { TenantDatabase } from '../../database/tenant-database.service';
import type { DomainEvent } from '../../events/domain-event';
import { NotificationService } from './notification.service';
import { draftForEvent, idsToName } from './rules';

/**
 * Turns domain events into alerts for owners and managers (INS-02). Runs in the worker.
 * Idempotent: the event id is the notification's source key.
 */
@Injectable()
export class AlertsSubscriber {
  constructor(
    private readonly tenantDb: TenantDatabase,
    private readonly notifications: NotificationService,
  ) {}

  @OnEvent('**', { suppressErrors: false })
  async handle(event: DomainEvent): Promise<void> {
    // Cheap pre-check with no database access: most events are not alerts.
    if (draftForEvent(event, () => '', 'XXX') === null) return;

    await this.tenantDb.forOrganization(event.organizationId, async (trx) => {
      const name = await this.notifications.names(trx, idsToName(event));
      const { currency } = await trx.selectFrom('organizations').select('currency').executeTakeFirstOrThrow();
      const draft = draftForEvent(event, name, currency)!;
      // Whoever did it already knows; tell the other supervisors.
      // Approval requests go to people who can approve; everything else to the supervisors.
      const audience = draft.kind === 'approval_requested' ? await this.notifications.approvers(trx) : await this.notifications.supervisors(trx);
      const recipients = audience.filter((id) => id !== event.actorId);
      await this.notifications.create(trx, { organizationId: event.organizationId, userIds: recipients, draft, sourceKey: `event:${event.id}` });
    });
  }
}
