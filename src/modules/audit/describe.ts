import { formatMoney, withMinorKeys } from '../../common/money';

/**
 * Turns an audit entry into one readable sentence for the viewer and exports. Pure: every
 * name it needs is either in the entry itself or passed in.
 */
export interface DescribableEntry {
  actionType: string;
  entityName: string | null;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

const FIELD_LABELS: Record<string, string> = {
  name: 'name',
  sku: 'SKU',
  barcode: 'barcode',
  category: 'category',
  unit: 'unit',
  sellingPriceMinor: 'price',
  wholesalePriceMinor: 'wholesale price',
  costPriceMinor: 'cost price',
  reorderLevel: 'reorder level',
  isActive: 'active',
  is_active: 'active',
  credit_limit_kobo: 'credit limit',
  type: 'customer type',
  phone: 'phone',
  address: 'address',
  eodVarianceAlertMinor: 'EOD variance alert',
  creditLimitMode: 'credit limit mode',
  defaultCreditLimitMinor: 'default credit limit',
  enabledOrderTypes: 'order types',
  dailyDigestHour: 'digest hour',
  enabled_payment_methods: 'payment methods',
  enabled_modules: 'modules',
  receipt_settings: 'receipt',
  required_fields: 'required fields',
  business_type: 'business type',
  country_code: 'country',
  logo_key: 'logo',
  wallet_cash_topups: 'cash wallet top-ups',
  late_close_buffer_minutes: 'late-closing buffer (minutes)',
  roleName: 'role',
  rateBps: 'rate (basis points)',
  application: 'applied',
  default_credit_terms_days: 'default credit terms (days)',
  credit_terms_days: 'credit terms (days)',
  defaultCreditTermsDays: 'default credit terms (days)',
  fullName: 'name',
  branchIds: 'branches',
  defaultLocationId: 'default branch',
};

function show(field: string, value: unknown, money: (v: unknown) => string): string {
  if (value === null || value === undefined || value === '') return '(none)';
  if (/(minor|kobo)$/i.test(field)) return money(value);
  if (Array.isArray(value)) return value.length ? value.join(', ') : '(none)';
  if (typeof value === 'object') return 'updated';
  if (typeof value === 'boolean') return value ? 'yes' : 'no';
  return String(value);
}

/** "price ₦300.00 → ₦350.00; reorder level 20 → 30" */
export function describeChanges(
  before: Record<string, unknown> | null,
  after: Record<string, unknown> | null,
  money: (v: unknown) => string = String,
): string {
  if (!before || !after) return '';
  return Object.keys(before)
    .filter((k) => k in after)
    .map((k) => `${FIELD_LABELS[k] ?? k.replace(/_/g, ' ')} ${show(k, before[k], money)} → ${show(k, after[k], money)}`)
    .join('; ');
}

/** display 'code' (NGN 350.00) for PDFs and plain text; 'symbol' (₦350.00) elsewhere. */
export function describeEntry(e: DescribableEntry, currency: string, display: 'symbol' | 'code' = 'symbol'): string {
  // Entries recorded before the rename carry "...Kobo" keys; read them as "...Minor".
  const a = withMinorKeys(e.after) ?? {};
  const b = withMinorKeys(e.before) ?? {};
  const money = (v: unknown) => (typeof v === 'number' ? formatMoney(v, currency, display) : String(v ?? ''));
  const who = e.entityName ?? '';

  switch (e.actionType) {
    case 'sale.completed':
      return `Sale #${String(a.number)} (${String(a.orderType ?? '').replace(/_/g, ' ')}) for ${money(a.totalMinor)}${Number(a.creditMinor) > 0 ? `, ${money(a.creditMinor)} on credit` : ''}`;
    case 'sale.voided':
      return `Voided sale #${String(a.number ?? '')}${a.reason ? `: "${String(a.reason)}"` : ''}`;
    case 'product.created':
      return `Added product ${String(a.name)} at ${money(a.sellingPriceMinor)}`;
    case 'product.updated':
      return `Changed ${who || 'product'}: ${describeChanges(b, a, money)}`;
    case 'stock.received':
      return `Received stock: ${plural(Array.isArray(a.items) ? a.items.length : 0, 'product')}${a.supplierName ? ` from ${String(a.supplierName)}` : ''}`;
    case 'stock.adjusted':
      return `${String(a.kind ?? 'Adjusted').replace(/_/g, ' ')} ${who}: ${String(b.quantity ?? '?')} → ${String(a.quantity ?? '?')}${a.reason ? ` ("${String(a.reason)}")` : ''}`;
    case 'stock.transferred':
      return `Transferred ${plural(Array.isArray(a.items) ? a.items.length : 0, 'product')} between branches`;
    case 'register.opened':
      return `Clocked in to ${String(a.registerName ?? 'a till')} with a ${money(a.openingFloatMinor)} float`;
    case 'register.closed':
      return `Closed till: counted ${money(a.countedCashMinor)}, expected ${money(a.expectedCashMinor)}, variance ${money(a.varianceMinor)}${a.varianceFlagged ? ' (flagged)' : ''}`;
    case 'register.cash_moved':
      return `${a.kind === 'pay_out' ? 'Paid out' : 'Paid in'} ${money(Math.abs(Number(a.amountMinor)))}: ${String(a.reason ?? '')}`;
    case 'customer.created':
      return `Added customer ${String(a.name)}`;
    case 'customer.updated':
      return `Changed customer ${who}: ${describeChanges(b, a, money)}`;
    case 'wallet.topped_up':
      return `Wallet top-up ${money(a.amountMinor)} by ${String(a.method)} for ${who}`;
    case 'wallet.debited':
      return `Paid ${money(Math.abs(Number(a.amountMinor)))} from ${who}'s wallet`;
    case 'wallet.refunded':
      return `Refunded ${money(a.amountMinor)} to ${who}'s wallet`;
    case 'wallet.adjusted':
      return `Adjusted ${who}'s wallet by ${money(a.amountMinor)}: "${String(a.reason ?? '')}"`;
    case 'debt.created':
      return `${who} took ${money(a.amountMinor)} on credit`;
    case 'debt.voided':
      return `Cancelled ${money(a.amountMinor)} debt for ${who} (sale voided)`;
    case 'repayment.recorded':
      return `${who} repaid ${money(a.amountMinor)} by ${String(a.method)}`;
    case 'credit.limit_overridden':
      return `Credit limit exceeded for ${who}: owes ${money(a.projectedMinor)} against ${money(a.limitMinor)}`;
    case 'user.created':
      return `Added ${String(a.role ?? 'staff')} ${String(a.fullName ?? '')}`;
    case 'user.pin_changed':
      return `Changed PIN for ${who}`;
    case 'user.pin_locked':
      return `PIN locked for ${who} after too many wrong attempts`;
    case 'organization.settings_updated':
      return `Changed business settings: ${describeChanges(b, a, money)}`;
    case 'delivery.assigned':
      return `Assigned delivery to ${String(a.driverName ?? 'a driver')}`;
    case 'delivery.confirmed':
      return `Delivered${Number(a.collectedMinor) > 0 ? `, collected ${money(a.collectedMinor)}` : ''} (proof: ${String(a.proof ?? '').replace(/_/g, ' ')})`;
    case 'delivery.failed':
      return `Delivery failed: "${String(a.reason ?? '')}"`;
    case 'delivery.cash_remitted':
      return `Driver handed in ${money(a.countedMinor)} (expected ${money(a.expectedMinor)})`;
    case 'threshold.crossed':
      return `Alert: ${String(a.rule ?? '').replace(/_/g, ' ')}`;
    case 'sync.flagged':
      return `Offline sale #${String(a.number)} flagged: ${(Array.isArray(a.flags) ? a.flags : []).join(', ').replace(/_/g, ' ')}`;
    case 'role.created':
      return `Created the ${String(a.name)} role`;
    case 'role.updated':
      return `Changed the ${String(a.name ?? who)} role${a.staffAffected ? ` (${String(a.staffAffected)} staff affected)` : ''}`;
    case 'user.updated':
      return `Changed ${who}: ${describeChanges(b, a, money)}`;
    case 'approval.granted':
      return `Manager approved: ${String(a.action ?? '').replace(/_/g, ' ')}`;
    case 'cart.item_removed':
      return `Removed ${money(a.valueMinor)} of items from a sale${a.approved ? ' (approved)' : a.approvalRequired ? ' WITHOUT the required approval' : ''}`;
    case 'cart.sale_cleared':
      return `Cleared a ${money(a.valueMinor)} sale${a.approved ? ' (approved)' : ' without a manager'}`;
    case 'custom_order.changed': {
      const what: Record<string, string> = {
        quoted: 'quoted', quote_edited: 'quote changed', confirmed: 'accepted and started', ready: 'ready', in_production: 'in production',
        delivered: 'handed over', cancelled: 'cancelled', artwork_approved: 'artwork approved by the customer',
      };
      const c = String(a.change);
      if (c === 'payment') return `Order #${String(a.number)} (${String(a.customerName)}): payment of ${money(a.amountMinor)} by ${String(a.method)}`;
      if (c === 'stage') return `Order #${String(a.number)}: ${String(a.stage)} ${String(a.stageStatus).replace(/_/g, ' ')}`;
      if (c === 'materials') return `Order #${String(a.number)}: materials used (${money(a.costMinor)})`;
      if (c === 'file') return `Order #${String(a.number)}: ${String(a.kind)} uploaded (${String(a.filename)})`;
      return `Order #${String(a.number)} for ${String(a.customerName)} ${what[c] ?? c.replace(/_/g, ' ')} (${money(a.totalMinor)})`;
    }
    case 'supplier.created':
      return `Added supplier ${String(a.name)}`;
    case 'supplier.updated':
      return `Changed supplier ${String(a.name ?? who)}: ${describeChanges(b, a, money)}`;
    case 'supplier.paid':
      return `Paid ${String(a.supplierName)} ${money(a.amountMinor)} by ${String(a.method)}`;
    case 'supplier.return':
      return `Returned stock to ${String(a.supplierName)} (${money(a.stockValueMinor)}), credit ${money(a.creditMinor)}: ${String(a.reason)}`;
    case 'purchase_order.changed':
      return `Purchase order #${String(a.number)} to ${String(a.supplierName)} ${String(a.change).replace(/_/g, ' ')} (${money(a.totalMinor)})`;
    case 'goods_receipt.changed':
      return `Delivery #${String(a.number)}${a.supplierName ? ` from ${String(a.supplierName)}` : ''} ${String(a.change)}`;
    case 'stock_count.changed':
      return `Stock count #${String(a.number)} ${String(a.change)}${a.corrections !== undefined ? ` (${String(a.corrections)} corrections)` : ''}`;
    case 'transfer.changed':
      return `Transfer #${String(a.number)} ${String(a.from)} → ${String(a.to)} ${String(a.change).replace(/_/g, ' ')}`;
    case 'approval.requested':
      return `Submitted for approval: ${String(a.title)}`;
    case 'stock.batch_details_set':
      return 'Gave starting stock its batch numbers and expiry dates';
    case 'tax.created':
      return `Added the ${String(a.name)} tax`;
    case 'tax.updated':
      return `Changed the ${String(a.name ?? who)} tax: ${describeChanges(b, a, money)}`;
    case 'audit.exported':
      return `Exported the audit log as ${String(a.format ?? '').toUpperCase()}`;
    default: {
      const [entity, verb] = e.actionType.split('.');
      return `${(entity ?? '').replace(/_/g, ' ')} ${(verb ?? '').replace(/_/g, ' ')}${who ? `: ${who}` : ''}`.trim();
    }
  }
}
