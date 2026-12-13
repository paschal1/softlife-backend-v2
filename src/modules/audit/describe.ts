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
};

function show(field: string, value: unknown, money: (v: unknown) => string): string {
  if (value === null || value === undefined || value === '') return '(none)';
  if (/(minor|kobo)$/i.test(field)) return money(value);
  if (Array.isArray(value)) return value.join(', ');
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
    case 'audit.exported':
      return `Exported the audit log as ${String(a.format ?? '').toUpperCase()}`;
    default: {
      const [entity, verb] = e.actionType.split('.');
      return `${(entity ?? '').replace(/_/g, ' ')} ${(verb ?? '').replace(/_/g, ' ')}${who ? `: ${who}` : ''}`.trim();
    }
  }
}
