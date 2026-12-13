/**
 * What a role can do. Each business edits its roles (Settings > Roles & permissions); the
 * built-in roles start with exactly the behaviour SoftLife had before roles were editable.
 *
 * Everyday till work needs no permission: making sales at your own till, clocking in, your own
 * End of Day, adding customers, wallet top-ups, repayments, seeing products and stock levels.
 */
export const PERMISSIONS = {
  // Sales & tills
  'sales.view_all': { group: 'Sales & tills', label: "See everyone's sales and End of Day reports, not just your own" },
  'sales.discount': { group: 'Sales & tills', label: 'Give discounts' },
  'sales.void': { group: 'Sales & tills', label: 'Void completed sales' },
  'registers.manage': { group: 'Sales & tills', label: "Add and rename tills; run End of Day and pay-outs on other people's tills" },
  // Customers & money
  'customers.manage': { group: 'Customers & money', label: 'Tag customers (wholesale, VIP, staff) and deactivate them' },
  'credit.limits': { group: 'Customers & money', label: 'Set credit limits' },
  'wallets.adjust': { group: 'Customers & money', label: 'Correct wallet balances' },
  'debts.view': { group: 'Customers & money', label: 'See the debt aging report' },
  // Products & stock
  'products.manage': { group: 'Products & stock', label: 'Add products and change prices' },
  'costs.view': { group: 'Products & stock', label: 'See cost prices and profit' },
  'stock.view_history': { group: 'Products & stock', label: 'See stock history' },
  'stock.receive': { group: 'Products & stock', label: 'Receive stock' },
  'stock.adjust': { group: 'Products & stock', label: 'Adjust stock, record wastage and stock counts' },
  'stock.transfer': { group: 'Products & stock', label: 'Transfer stock between branches' },
  'suppliers.manage': { group: 'Products & stock', label: 'Manage suppliers and purchase orders' },
  'orders.manage': { group: 'Customers & money', label: 'Create quotes and orders, take payments on them and hand them over' },
  'orders.produce': { group: 'Customers & money', label: 'Move custom orders through production, upload artwork and record materials used' },
  'orders.waive': { group: 'Customers & money', label: 'Start an order without its deposit, or hand it over with a balance owing' },
  'payables.pay': { group: 'Customers & money', label: 'Record payments to suppliers' },
  // Deliveries
  'deliveries.drive': { group: 'Deliveries', label: 'Can be assigned deliveries (appears as a driver)' },
  'deliveries.dispatch': { group: 'Deliveries', label: "Manage all deliveries: assign drivers, see codes, handle drivers' cash" },
  // Reports & oversight
  'insights.view': { group: 'Reports & oversight', label: 'See the dashboard and receive business alerts and the daily digest' },
  'audit.view': { group: 'Reports & oversight', label: 'See the audit log' },
  'audit.export': { group: 'Reports & oversight', label: 'Export the audit log' },
  'sync.review': { group: 'Reports & oversight', label: 'Review flagged offline sales' },
  // Team & business
  'staff.manage': { group: 'Team & business', label: 'Add staff, change their roles and reset PINs (never above your own access)' },
  'branches.manage': { group: 'Team & business', label: 'Manage branches and opening hours' },
  'settings.view': { group: 'Team & business', label: 'See business settings' },
  'settings.manage': { group: 'Team & business', label: 'Change business settings, payment methods, modules and receipts' },
  'roles.manage': { group: 'Team & business', label: 'Change roles, permissions and approval rules' },
  // Approvals
  'approvals.give': { group: 'Approvals', label: "Approve other people's actions with your PIN" },
} as const;

export type Permission = keyof typeof PERMISSIONS;
export const ALL_PERMISSIONS = Object.keys(PERMISSIONS) as Permission[];

export function isPermission(value: string): value is Permission {
  return value in PERMISSIONS;
}

/** The built-in roles, as SoftLife behaved before roles were editable. */
export const BUILT_IN_ROLES: Record<'owner' | 'manager' | 'cashier' | 'driver', { name: string; permissions: Permission[] }> = {
  owner: { name: 'Owner', permissions: ALL_PERMISSIONS },
  manager: {
    name: 'Manager',
    permissions: [
      'sales.view_all', 'sales.discount', 'sales.void', 'registers.manage',
      'customers.manage', 'debts.view',
      'products.manage', 'costs.view', 'stock.view_history', 'stock.receive', 'stock.adjust', 'stock.transfer', 'suppliers.manage', 'orders.manage', 'orders.produce',
      'deliveries.dispatch',
      'insights.view', 'audit.view', 'audit.export', 'sync.review',
      'staff.manage', 'settings.view',
      'approvals.give',
    ],
  },
  cashier: { name: 'Cashier', permissions: [] },
  driver: { name: 'Driver', permissions: ['deliveries.drive'] },
};

/** Effective permissions: the Owner role always has everything, including permissions added later. */
export function effectivePermissions(kind: string, stored: readonly string[]): ReadonlySet<Permission> {
  return new Set(kind === 'owner' ? ALL_PERMISSIONS : stored.filter(isPermission));
}

/** "a has everything b has": used so nobody grants, or manages someone with, more than they hold. */
export function covers(a: ReadonlySet<Permission>, b: Iterable<Permission>): boolean {
  for (const p of b) if (!a.has(p)) return false;
  return true;
}
