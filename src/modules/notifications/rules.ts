import type { NotificationSeverity } from '../../database/database.types';
import type { DomainEvent } from '../../events/domain-event';
import { formatMoney, withMinorKeys } from '../../common/money';

export const NOTIFICATION_KINDS = [
  'low_stock',
  'register_variance',
  'driver_cash_variance',
  'credit_override',
  'sale_voided',
  'pin_locked',
  'sync_flagged',
  'delivery_failed',
  'debt_overdue',
  'daily_digest',
  'export_ready',
  'till_left_open',
  'cart_unapproved',
  'stock_expiring',
  'approval_requested',
  'transfer_short',
  'order_ready',
  'order_payment',
] as const;
export type NotificationKind = (typeof NOTIFICATION_KINDS)[number];

export interface NotificationDraft {
  kind: NotificationKind;
  severity: NotificationSeverity;
  title: string;
  body: string;
  data: Record<string, unknown>;
}

/** Human names for ids mentioned in an event (staff, tills, customers, branches). */
export type NameLookup = (id: unknown) => string;


const FLAG_TEXT: Record<string, string> = {
  price_differs_from_catalogue: 'sold at an old price',
  wallet_shortfall_moved_to_credit: 'wallet shortfall moved to debt',
  credit_limit_exceeded: 'over the credit limit',
  unapproved_discount: 'discount without manager approval',
  unapproved_credit_limit: 'credit override without manager approval',
  unapproved_credit_over_limit: 'credit override without manager approval',
  unapproved_below_cost: 'sold below cost without manager approval',
  payment_method_disabled: 'a payment method that is switched off',
  missing_customer: 'no customer attached',
  discount_without_note: 'a discount without a note',
  sold_expired_stock: 'expired stock sold',
  tax_differs_from_settings: 'tax different from the current settings',
};

/**
 * INS-02: which events become alerts for owners and managers, and how they read.
 * Returns null for events nobody needs to be told about.
 */
export function draftForEvent(event: DomainEvent, name: NameLookup, currency: string): NotificationDraft | null {
  const p = withMinorKeys(event.payload as Record<string, unknown>)!;
  const money = (minor: unknown) => formatMoney(Math.abs(Number(minor ?? 0)), currency);

  switch (event.type) {
    case 'threshold.crossed': {
      if (p.rule === 'low_stock') {
        return {
          kind: 'low_stock',
          severity: 'warning',
          title: `Low stock: ${String(p.productName)}`,
          body: `${String(p.quantity)} left at ${name(p.locationId)} (reorder level ${String(p.reorderLevel)}).`,
          data: { productId: event.aggregateId, locationId: p.locationId },
        };
      }
      if (p.rule === 'register_variance') {
        const short = Number(p.varianceMinor) < 0;
        return {
          kind: 'register_variance',
          severity: short ? 'critical' : 'warning',
          title: `Till ${short ? 'short' : 'over'} by ${money(p.varianceMinor)}`,
          body: `${name(p.staffId)} closed ${name(p.registerId)} ${money(p.varianceMinor)} ${short ? 'short' : 'over'}. You're alerted above ${money(p.thresholdMinor)}.`,
          data: { registerSessionId: event.aggregateId },
        };
      }
      if (p.rule === 'driver_cash_variance') {
        const short = Number(p.varianceMinor) < 0;
        return {
          kind: 'driver_cash_variance',
          severity: short ? 'critical' : 'warning',
          title: `Driver cash ${short ? 'short' : 'over'} by ${money(p.varianceMinor)}`,
          body: `${name(event.aggregateId)} handed in ${money(p.varianceMinor)} ${short ? 'less' : 'more'} than they collected on deliveries.`,
          data: { remittanceId: p.remittanceId, driverId: event.aggregateId },
        };
      }
      return null;
    }

    case 'credit.limit_overridden':
      return {
        kind: 'credit_override',
        severity: 'warning',
        title: `Credit limit exceeded: ${name(event.aggregateId)}`,
        body: `Now owes ${money(p.projectedMinor)} against a ${money(p.limitMinor)} limit. Approved by ${name(p.approvedBy)}.`,
        data: { customerId: event.aggregateId, saleId: p.saleId },
      };

    case 'sale.voided':
      return {
        kind: 'sale_voided',
        severity: 'info',
        title: `Sale #${String(p.number)} voided`,
        body: `By ${name(event.actorId)}${p.approvedBy ? `, approved by ${name(p.approvedBy)}` : ''}: "${String(p.reason)}".`,
        data: { saleId: event.aggregateId },
      };

    case 'user.pin_locked':
      return {
        kind: 'pin_locked',
        severity: 'warning',
        title: `PIN locked: ${name(event.aggregateId)}`,
        body: `Too many wrong PIN attempts on ${name(event.actorId)}'s till. Locked for ${String(p.lockedForMinutes ?? 15)} minutes.`,
        data: { userId: event.aggregateId },
      };

    case 'sync.flagged': {
      const flags = Array.isArray(p.flags) ? (p.flags as string[]) : [];
      return {
        kind: 'sync_flagged',
        severity: 'warning',
        title: `Offline sale #${String(p.number)} needs a look`,
        body: `Recorded by ${name(event.actorId)} while offline: ${flags.map((f) => FLAG_TEXT[f] ?? f.replace(/_/g, ' ')).join(', ')}.`,
        data: { saleId: event.aggregateId },
      };
    }

    case 'approval.requested':
      return {
        kind: 'approval_requested',
        severity: 'info',
        title: `Waiting for approval: ${String(p.title ?? 'a submission')}`,
        body: `${name(event.actorId)} submitted it${typeof p.valueMinor === 'number' && p.valueMinor ? ` (${money(p.valueMinor)})` : ''}. Open the approval queue to decide.`,
        data: { kind: p.kind, id: event.aggregateId },
      };

    case 'custom_order.changed':
      if (p.change === 'ready') {
        return { kind: 'order_ready', severity: 'info', title: `Order #${String(p.number)} is ready`, body: `${String(p.customerName)}${p.title ? `: ${String(p.title)}` : ''}. Tell the customer and take the balance.`, data: { orderId: event.aggregateId } };
      }
      if (p.change === 'confirmed' && p.depositWaived) {
        return { kind: 'order_payment', severity: 'warning', title: `Order #${String(p.number)} started without its deposit`, body: `${String(p.customerName)}, ${money(p.totalMinor)} job. ${name(event.actorId)} waived the deposit.`, data: { orderId: event.aggregateId } };
      }
      if (p.change === 'delivered' && Number(p.balanceLeftMinor) > 0) {
        return { kind: 'order_payment', severity: 'warning', title: `Order #${String(p.number)} handed over with ${money(p.balanceLeftMinor)} owing`, body: `${String(p.customerName)}. ${name(event.actorId)} handed it over before it was paid in full.`, data: { orderId: event.aggregateId } };
      }
      return null;

    case 'transfer.changed':
      if (p.change !== 'received_short') return null;
      return {
        kind: 'transfer_short',
        severity: 'warning',
        title: `Transfer #${String(p.number)} arrived short`,
        body: `${String(p.from)} → ${String(p.to)}: ${money(p.missingValueMinor)} of stock didn't arrive. See the transfer for reasons.`,
        data: { transferId: event.aggregateId },
      };

    case 'cart.item_removed':
    case 'cart.sale_cleared': {
      const cleared = event.type === 'cart.sale_cleared';
      // Unapproved when approval was required, or any sale with value cleared without a manager.
      if (p.approved || !(p.approvalRequired || (cleared && Number(p.valueMinor) > 0))) return null;
      return {
        kind: 'cart_unapproved',
        severity: 'warning',
        title: cleared ? `${name(event.actorId)} cleared a ${money(p.valueMinor)} sale` : `${name(event.actorId)} removed ${money(p.valueMinor)} of items`,
        body: p.approvalRequired ? 'No manager approved it, though your approval rules require one.' : 'No manager approved it. Check the till if this is unusual.',
        data: { cartEventId: event.aggregateId, registerSessionId: p.registerSessionId },
      };
    }

    case 'delivery.failed':
      return {
        kind: 'delivery_failed',
        severity: 'info',
        title: 'Delivery failed',
        body: `${name(p.driverId)}: "${String(p.reason)}" (attempt ${String(p.attempt ?? 1)}). Reassign it from the delivery queue.`,
        data: { deliveryId: event.aggregateId },
      };

    default:
      return null;
  }
}

/** Every id a draft might need a name for. */
export function idsToName(event: DomainEvent): string[] {
  const p = event.payload as Record<string, unknown>;
  const candidates = [event.aggregateId, event.actorId, p.locationId, p.staffId, p.registerId, p.approvedBy, p.driverId];
  return [...new Set(candidates.filter((v): v is string => typeof v === 'string'))];
}
