import { formatAmount as amountIn, formatMoney } from '../../common/money';
import type { ReceiptSettings } from '../settings/policies';

/**
 * Receipt rendering: plain text for thermal printers, HTML for screens and WhatsApp links.
 * Pure functions, no I/O. Amounts are minor units of `currency`.
 */

export interface ReceiptData {
  businessName: string;
  /** ISO 4217, e.g. NGN, GHS, KES. */
  currency: string;
  branchName: string;
  branchAddress: string | null;
  branchPhone: string | null;
  saleNumber: number;
  occurredAt: Date;
  timezone: string;
  cashierName: string;
  registerName: string;
  customerName: string | null;
  orderType: string;
  items: { name: string; quantity: number; unit: string; unitPriceMinor: number; discountMinor: number; lineTotalMinor: number }[];
  subtotalMinor: number;
  discountMinor: number;
  totalMinor: number;
  payments: { method: string; amountMinor: number; tenderedMinor: number | null; reference: string | null }[];
  changeMinor: number;
  creditMinor: number;
  delivery: { fulfilment: 'delivery' | 'pickup'; address: string | null; date: string; code: string | null; codMinor: number } | null;
  status: 'completed' | 'voided';
  voidReason: string | null;
  /** What the owner chose to show (Settings > Receipt). */
  settings: ReceiptSettings;
  /** For the HTML receipt only: the logo as a data: URL, when shown. */
  logoDataUri: string | null;
  /** Taxes charged: added ones are part of the total; included ones are shown for information. */
  taxes: { label: string; amountMinor: number; inclusive: boolean }[];
  /** When the credit balance is due (YYYY-MM-DD). */
  creditDueDate: string | null;
  /** Where to pay by transfer; shown only when money is still due. */
  bankAccount: { bankName: string; accountName: string; accountNumber: string } | null;
}

/** Money still to pay after this receipt: credit, or due on delivery/collection. */
const stillDue = (r: ReceiptData) => r.creditMinor + (r.delivery?.codMinor ?? 0);

const METHOD_LABELS: Record<string, string> = {
  cash: 'Cash',
  transfer: 'Transfer',
  card: 'POS/Card',
  mobile_money: 'Mobile money',
  wallet: 'Wallet',
  credit: 'Credit (owed)',
  pay_on_delivery: 'Pay on delivery',
};

const ORDER_LABELS: Record<string, string> = {
  walk_in: 'Walk-in',
  delivery: 'Delivery',
  credit: 'Credit',
  pre_order: 'Pre-order',
  wholesale: 'Wholesale',
};

function formatWhen(at: Date, timezone: string): string {
  try {
    return new Intl.DateTimeFormat('en-GB', {
      timeZone: timezone,
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(at);
  } catch {
    return at.toISOString();
  }
}

/**
 * Fixed-width text for 58mm (32 columns) or 80mm (48 columns) thermal printers.
 * Uses the currency code ("NGN") rather than a symbol: cheap Bluetooth printers lack glyphs like ₦ and ₵.
 */
export function renderText(r: ReceiptData, width: 32 | 48 = 32): string {
  const formatAmount = (minor: number) => amountIn(minor, r.currency);
  const lines: string[] = [];
  const center = (s: string) => {
    const t = s.slice(0, width);
    return ' '.repeat(Math.max(0, Math.floor((width - t.length) / 2))) + t;
  };
  const pair = (left: string, right: string) => {
    const room = width - right.length - 1;
    const l = left.length > room ? left.slice(0, Math.max(0, room)) : left;
    return l + ' '.repeat(Math.max(1, width - l.length - right.length)) + right;
  };
  const rule = '-'.repeat(width);

  const s = r.settings;
  if (r.status === 'voided') lines.push(center('*** VOID ***'));
  if (s.showBusinessName) lines.push(center(r.businessName.toUpperCase()));
  lines.push(center(r.branchName));
  if (s.showBranchAddress && r.branchAddress) lines.push(...wrap(r.branchAddress, width).map(center));
  if (s.showBranchPhone && r.branchPhone) lines.push(center(`Tel: ${r.branchPhone}`));
  lines.push(rule);
  lines.push(s.showOrderType ? pair(`Receipt #${r.saleNumber}`, ORDER_LABELS[r.orderType] ?? r.orderType) : `Receipt #${r.saleNumber}`);
  lines.push(formatWhen(r.occurredAt, r.timezone));
  if (s.showCashier) lines.push(`Served by: ${r.cashierName} (${r.registerName})`.slice(0, width));
  if (s.showCustomer && r.customerName) lines.push(`Customer: ${r.customerName}`.slice(0, width));
  lines.push(rule);

  for (const item of r.items) {
    lines.push(...wrap(item.name, width));
    lines.push(pair(`  ${item.quantity} ${item.unit} x ${formatAmount(item.unitPriceMinor)}`, formatAmount(item.quantity * item.unitPriceMinor)));
    if (item.discountMinor > 0) lines.push(pair('  Discount', `-${formatAmount(item.discountMinor)}`));
  }

  lines.push(rule);
  if (r.discountMinor > 0) {
    lines.push(pair('Subtotal', formatAmount(r.subtotalMinor)));
    lines.push(pair('Discount', `-${formatAmount(r.discountMinor)}`));
  }
  for (const t of r.taxes.filter((t) => !t.inclusive)) lines.push(pair(t.label, formatAmount(t.amountMinor)));
  lines.push(pair(`TOTAL (${r.currency})`, formatAmount(r.totalMinor)));
  for (const t of r.taxes.filter((t) => t.inclusive)) lines.push(pair(`  Includes ${t.label}`, formatAmount(t.amountMinor)));
  for (const p of r.payments) {
    lines.push(pair(METHOD_LABELS[p.method] ?? p.method, formatAmount(p.amountMinor)));
    if (s.showTenderedAndChange && p.tenderedMinor !== null) lines.push(pair('  Tendered', formatAmount(p.tenderedMinor)));
    if (s.showTransferReference && p.reference) lines.push(`  Ref: ${p.reference}`.slice(0, width));
  }
  if (s.showTenderedAndChange && r.changeMinor > 0) lines.push(pair('Change', formatAmount(r.changeMinor)));
  if (r.creditMinor > 0) lines.push(pair('Balance owed', formatAmount(r.creditMinor)));
  if (r.creditMinor > 0 && r.creditDueDate) lines.push(pair('  Due by', r.creditDueDate));
  if (s.showBankAccount && r.bankAccount && stillDue(r) > 0) {
    lines.push('Pay by transfer to:');
    lines.push(`  ${r.bankAccount.bankName}`.slice(0, width));
    lines.push(`  ${r.bankAccount.accountNumber}`.slice(0, width));
    lines.push(`  ${r.bankAccount.accountName}`.slice(0, width));
  }

  if (r.delivery) {
    const pickup = r.delivery.fulfilment === 'pickup';
    lines.push(rule);
    lines.push(pickup ? `Collect on ${r.delivery.date}` : `Delivery on ${r.delivery.date}`);
    if (r.delivery.address) lines.push(...wrap(r.delivery.address, width));
    if (r.delivery.code) {
      lines.push(center(`${pickup ? 'COLLECTION' : 'DELIVERY'} CODE: ${r.delivery.code}`));
      lines.push(...wrap(pickup ? 'Show this code when you collect.' : 'Give this code to the driver only when you receive your goods.', width).map(center));
    }
  }
  if (r.status === 'voided' && r.voidReason) {
    lines.push(rule);
    lines.push(...wrap(`VOIDED: ${r.voidReason}`, width));
  }
  lines.push(rule);
  for (const line of s.footer.split('\n').filter((l) => l.trim())) lines.push(...wrap(line, width).map(center));
  lines.push(center('Powered by SoftLife'));
  return lines.join('\n') + '\n';
}

function wrap(text: string, width: number): string[] {
  const words = text.split(/\s+/).filter(Boolean);
  const out: string[] = [];
  let line = '';
  for (const word of words) {
    const w = word.length > width ? word.slice(0, width) : word;
    if (!line) line = w;
    else if (line.length + 1 + w.length <= width) line += ` ${w}`;
    else {
      out.push(line);
      line = w;
    }
  }
  if (line) out.push(line);
  return out;
}

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

/** A self-contained, mobile-friendly receipt page (opens from a WhatsApp link, prints on A4 or 80mm). */
export function renderHtml(r: ReceiptData): string {
  const e = escapeHtml;
  const st = r.settings;
  const money = (minor: number) => formatMoney(minor, r.currency);
  const itemRows = r.items
    .map(
      (i) => `<tr><td>${e(i.name)}<div class="sub">${i.quantity} ${e(i.unit)} × ${money(i.unitPriceMinor)}${
        i.discountMinor > 0 ? ` · discount −${money(i.discountMinor)}` : ''
      }</div></td><td class="num">${money(i.lineTotalMinor)}</td></tr>`,
    )
    .join('');
  const paymentRows = r.payments
    .map(
      (p) => `<tr><td>${e(METHOD_LABELS[p.method] ?? p.method)}${st.showTransferReference && p.reference ? `<div class="sub">Ref: ${e(p.reference)}</div>` : ''}${
        st.showTenderedAndChange && p.tenderedMinor !== null ? `<div class="sub">Tendered ${money(p.tenderedMinor)}</div>` : ''
      }</td><td class="num">${money(p.amountMinor)}</td></tr>`,
    )
    .join('');

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>Receipt #${r.saleNumber} · ${e(r.businessName)}</title>
<style>
  :root { --ink:#14171A; --muted:#5f6b76; --line:#e3e6e8; --accent:#0F6B47; --bg:#f4f5f4; --paper:#fff; }
  @media (prefers-color-scheme: dark) { :root { --ink:#eef1ef; --muted:#9aa5ad; --line:#2c3236; --bg:#111416; --paper:#1a1e21; } }
  * { box-sizing: border-box; }
  body { margin:0; background:var(--bg); color:var(--ink); font: 15px/1.45 -apple-system, "Segoe UI", Roboto, Arial, sans-serif;
         padding: env(safe-area-inset-top,0) 0 env(safe-area-inset-bottom,0); }
  .receipt { max-width: 420px; margin: 16px auto; background:var(--paper); border:1px solid var(--line); border-radius:12px; padding:20px; }
  h1 { font-size:18px; margin:0; text-align:center; }
  .center { text-align:center; } .muted, .sub { color:var(--muted); font-size:13px; }
  .meta { display:flex; justify-content:space-between; margin:12px 0 4px; font-weight:600; }
  table { width:100%; border-collapse:collapse; } td { padding:6px 0; border-top:1px solid var(--line); vertical-align:top; }
  .num { text-align:right; white-space:nowrap; padding-left:12px; }
  .total td { font-weight:700; font-size:17px; border-top:2px solid var(--ink); }
  .void { color:#b3261e; border:2px solid #b3261e; border-radius:8px; text-align:center; font-weight:700; padding:6px; margin-bottom:12px; }
  .code { margin-top:12px; padding:10px; border:1px dashed var(--accent); border-radius:8px; text-align:center; }
  .code b { font-size:22px; letter-spacing:4px; color:var(--accent); }
  .logo { max-height:64px; max-width:160px; margin-bottom:8px; }
  .foot { margin-top:16px; text-align:center; color:var(--muted); font-size:12px; }
  .foot b { color:var(--accent); }
  @media print { body { background:#fff; } .receipt { border:none; margin:0; max-width:none; } }
</style></head>
<body><main class="receipt">
  ${r.status === 'voided' ? `<div class="void">VOIDED${r.voidReason ? ` — ${e(r.voidReason)}` : ''}</div>` : ''}
  ${st.showLogo && r.logoDataUri ? `<div class="center"><img class="logo" src="${e(r.logoDataUri)}" alt=""></div>` : ''}
  ${st.showBusinessName ? `<h1>${e(r.businessName)}</h1>` : ''}
  <div class="center muted">${e(r.branchName)}${st.showBranchAddress && r.branchAddress ? ` · ${e(r.branchAddress)}` : ''}${st.showBranchPhone && r.branchPhone ? ` · ${e(r.branchPhone)}` : ''}</div>
  <div class="meta"><span>Receipt #${r.saleNumber}</span><span>${st.showOrderType ? e(ORDER_LABELS[r.orderType] ?? r.orderType) : ''}</span></div>
  <div class="muted">${e(formatWhen(r.occurredAt, r.timezone))}${st.showCashier ? ` · ${e(r.cashierName)} · ${e(r.registerName)}` : ''}</div>
  ${st.showCustomer && r.customerName ? `<div class="muted">Customer: ${e(r.customerName)}</div>` : ''}
  <table style="margin-top:12px">${itemRows}
    ${r.discountMinor > 0 ? `<tr><td>Subtotal</td><td class="num">${money(r.subtotalMinor)}</td></tr><tr><td>Discount</td><td class="num">−${money(r.discountMinor)}</td></tr>` : ''}
    ${r.taxes.filter((t) => !t.inclusive).map((t) => `<tr><td>${e(t.label)}</td><td class="num">${money(t.amountMinor)}</td></tr>`).join('')}
    <tr class="total"><td>Total</td><td class="num">${money(r.totalMinor)}</td></tr>
    ${r.taxes.filter((t) => t.inclusive).map((t) => `<tr><td class="sub">Includes ${e(t.label)}</td><td class="num sub">${money(t.amountMinor)}</td></tr>`).join('')}
    ${paymentRows}
    ${st.showTenderedAndChange && r.changeMinor > 0 ? `<tr><td>Change</td><td class="num">${money(r.changeMinor)}</td></tr>` : ''}
    ${r.creditMinor > 0 ? `<tr><td><b>Balance owed</b>${r.creditDueDate ? `<div class="sub">Due by ${e(r.creditDueDate)}</div>` : ''}</td><td class="num"><b>${money(r.creditMinor)}</b></td></tr>` : ''}
  </table>
  ${
    r.delivery
      ? `<p class="muted">${r.delivery.fulfilment === 'pickup' ? `Collect on ${e(r.delivery.date)}` : `Delivery on ${e(r.delivery.date)}${r.delivery.address ? ` to ${e(r.delivery.address)}` : ''}`}</p>${
          r.delivery.code
            ? `<div class="code">${r.delivery.fulfilment === 'pickup' ? 'Collection' : 'Delivery'} code <b>${e(r.delivery.code)}</b><div class="sub">${
                r.delivery.fulfilment === 'pickup' ? 'Show this when you collect.' : 'Give it to the driver only when you receive your goods.'
              }</div></div>`
            : ''
        }`
      : ''
  }
  ${
    st.showBankAccount && r.bankAccount && stillDue(r) > 0
      ? `<div class="code">Pay by transfer<div class="sub">${e(r.bankAccount.bankName)}</div><b>${e(r.bankAccount.accountNumber)}</b><div class="sub">${e(r.bankAccount.accountName)}</div></div>`
      : ''
  }
  <div class="foot">${st.footer.split('\n').filter((l) => l.trim()).map(e).join('<br>')}${st.footer.trim() ? '<br>' : ''}Powered by <b>SoftLife</b></div>
</main></body></html>`;
}
