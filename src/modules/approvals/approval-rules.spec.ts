import { BUILT_IN_ROLES, covers, effectivePermissions, type Permission } from '../../common/permissions';
import { approvalRules, canApprove, DEFAULT_APPROVAL_RULES, needsApproval } from './approval-rules';

const perms = (list: Permission[]) => new Set(list);
const cashier = perms(BUILT_IN_ROLES.cashier.permissions);
const manager = perms(BUILT_IN_ROLES.manager.permissions);
const rules = DEFAULT_APPROVAL_RULES;

describe('needsApproval', () => {
  it('matches how SoftLife behaved before: cashiers need a manager for discounts and voids, managers do not', () => {
    expect(needsApproval(cashier, 'discount', rules)).toBe(true);
    expect(needsApproval(cashier, 'void_sale', rules)).toBe(true);
    expect(needsApproval(manager, 'discount', rules)).toBe(false);
    expect(needsApproval(manager, 'void_sale', rules)).toBe(false);
  });

  it('a cashier given the discount permission still follows the discount rule, with its threshold', () => {
    const trusted = perms(['sales.discount']);
    const tenPercent = approvalRules({ discount: { enabled: true, above: 10 } });
    expect(needsApproval(trusted, 'discount', tenPercent, { percent: 5 })).toBe(false);
    expect(needsApproval(trusted, 'discount', tenPercent, { percent: 15 })).toBe(true);
    expect(needsApproval(trusted, 'discount', approvalRules({ discount: { enabled: false } }), { percent: 50 })).toBe(false);
  });

  it('missing the permission always needs approval, whatever the rule says', () => {
    expect(needsApproval(cashier, 'receive_stock', rules)).toBe(true); // rule off by default, but no permission
    expect(needsApproval(perms(['stock.receive']), 'receive_stock', rules)).toBe(false);
  });

  it('pay-outs above an amount', () => {
    const r = approvalRules({ pay_out: { enabled: true, above: 500_000 } });
    expect(needsApproval(cashier, 'pay_out', r, { amountMinor: 200_000 })).toBe(false);
    expect(needsApproval(cashier, 'pay_out', r, { amountMinor: 600_000 })).toBe(true);
  });
});

describe('approvalRules', () => {
  it('voids and credit overrides cannot be switched off', () => {
    const r = approvalRules({ void_sale: { enabled: false }, credit_over_limit: { enabled: false } });
    expect(r.void_sale.enabled).toBe(true);
    expect(r.credit_over_limit.enabled).toBe(true);
  });

  it('ignores junk and keeps defaults', () => {
    expect(approvalRules({ discount: { enabled: 'no', above: -5 } })).toEqual(DEFAULT_APPROVAL_RULES);
  });
});

describe('who can approve, and no privilege escalation', () => {
  it('approvers need approvals.give and the action\'s permission', () => {
    expect(canApprove(manager, 'void_sale')).toBe(true);
    expect(canApprove(perms(['approvals.give']), 'void_sale')).toBe(false);
    expect(canApprove(perms(['approvals.give']), 'remove_item')).toBe(true);
  });

  it('the Owner role has every permission, including future ones', () => {
    expect(effectivePermissions('owner', []).has('roles.manage')).toBe(true);
    expect(effectivePermissions('custom', ['sales.void', 'made.up']).has('sales.void')).toBe(true);
    expect([...effectivePermissions('custom', ['made.up'])]).toEqual([]);
  });

  it('covers() is how nobody grants more than they hold', () => {
    expect(covers(manager, BUILT_IN_ROLES.cashier.permissions)).toBe(true);
    expect(covers(manager, BUILT_IN_ROLES.owner.permissions)).toBe(false);
  });
});
