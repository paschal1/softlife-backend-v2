import type { Permission } from '../../common/permissions';

/**
 * Approval rules (Settings > Approval rules): which actions need a second person's PIN.
 *
 * An action needs approval when the person EITHER lacks the permission for it, OR the owner
 * has switched the rule on and the person is not an approver. Approvers (approvals.give) are
 * never asked to approve themselves. The approver must hold approvals.give and the action's
 * permission, if it has one.
 */
export const APPROVAL_ACTIONS = {
  discount: { label: 'Give a discount', permission: 'sales.discount', configurable: true, threshold: 'percent' },
  void_sale: { label: 'Void a completed sale', permission: 'sales.void', configurable: false, threshold: null },
  below_cost: { label: 'Sell below cost price', permission: null, configurable: true, threshold: null },
  credit_over_limit: { label: "Go over a customer's credit limit", permission: null, configurable: false, threshold: null },
  remove_item: { label: 'Remove an item after adding it to a sale', permission: null, configurable: true, threshold: null },
  clear_sale: { label: 'Clear a whole sale', permission: null, configurable: true, threshold: null },
  pay_out: { label: 'Pay out cash from the till', permission: null, configurable: true, threshold: 'amount' },
  close_with_variance: { label: 'Close a till with a flagged variance', permission: null, configurable: true, threshold: null },
  receive_stock: { label: 'Receive stock', permission: 'stock.receive', configurable: true, threshold: null },
  adjust_stock: { label: 'Adjust stock or record wastage', permission: 'stock.adjust', configurable: true, threshold: null },
  transfer_stock: { label: 'Transfer stock between branches', permission: 'stock.transfer', configurable: true, threshold: null },
  purchase_order: { label: 'Place a purchase order', permission: 'suppliers.manage', configurable: true, threshold: 'amount' },
} as const satisfies Record<string, { label: string; permission: Permission | null; configurable: boolean; threshold: 'percent' | 'amount' | null }>;

export type ApprovalAction = keyof typeof APPROVAL_ACTIONS;
export const APPROVAL_ACTION_KEYS = Object.keys(APPROVAL_ACTIONS) as ApprovalAction[];

export interface ApprovalRule {
  enabled: boolean;
  /** discount: only above this percent of the sale; pay_out: only above this amount (minor units). */
  above: number | null;
}
export type ApprovalRules = Record<ApprovalAction, ApprovalRule>;

/** Safe by default (design brief principle 4). */
export const DEFAULT_APPROVAL_RULES: ApprovalRules = {
  discount: { enabled: true, above: null },
  void_sale: { enabled: true, above: null },
  below_cost: { enabled: true, above: null },
  credit_over_limit: { enabled: true, above: null },
  remove_item: { enabled: true, above: null },
  clear_sale: { enabled: true, above: null },
  pay_out: { enabled: false, above: null },
  close_with_variance: { enabled: false, above: null },
  receive_stock: { enabled: false, above: null },
  adjust_stock: { enabled: true, above: null },
  transfer_stock: { enabled: false, above: null },
  purchase_order: { enabled: true, above: null },
};

export function approvalRules(stored: unknown): ApprovalRules {
  const out = structuredClone(DEFAULT_APPROVAL_RULES);
  if (stored && typeof stored === 'object') {
    for (const key of APPROVAL_ACTION_KEYS) {
      const s = (stored as Record<string, unknown>)[key] as Partial<ApprovalRule> | undefined;
      if (!s || typeof s !== 'object') continue;
      if (APPROVAL_ACTIONS[key].configurable && typeof s.enabled === 'boolean') out[key].enabled = s.enabled;
      if (APPROVAL_ACTIONS[key].threshold && (s.above === null || (typeof s.above === 'number' && s.above >= 0))) out[key].above = s.above ?? null;
    }
  }
  return out;
}

/** How big the action is, for rules with a threshold. */
export interface ApprovalContext {
  /** discount as a percent of the sale subtotal */
  percent?: number;
  /** pay_out amount in minor units */
  amountMinor?: number;
}

export function needsApproval(
  permissions: ReadonlySet<Permission>,
  action: ApprovalAction,
  rules: ApprovalRules,
  context: ApprovalContext = {},
): boolean {
  const def = APPROVAL_ACTIONS[action];
  if (def.permission && !permissions.has(def.permission)) return true;
  if (permissions.has('approvals.give')) return false;
  const rule = rules[action];
  if (!rule.enabled) return false;
  if (def.threshold === 'percent' && rule.above !== null) return (context.percent ?? 0) > rule.above;
  if (def.threshold === 'amount' && rule.above !== null) return (context.amountMinor ?? 0) > rule.above;
  return true;
}

/** Can this person approve that action for someone else? */
export function canApprove(permissions: ReadonlySet<Permission>, action: ApprovalAction): boolean {
  const def = APPROVAL_ACTIONS[action];
  return permissions.has('approvals.give') && (!def.permission || permissions.has(def.permission));
}
