import { formatMoney } from '../../common/money';

/** Everything in the daily summary (INS-01) — the digest message and the dashboard API share it. */
export interface DailySummary {
  date: string;
  sales: { count: number; totalMinor: number; voidedCount: number; byMethod: Record<string, number>; taxMinor: number; costMinor: number | null; grossProfitMinor: number | null };
  topProducts: { productId: string; name: string; quantity: number; revenueMinor: number }[];
  registers: { flaggedClosings: number; netVarianceMinor: number; stillOpen: { registerName: string; staffName: string; openedAt: Date }[] };
  debt: { newCreditMinor: number; repaidMinor: number; outstandingMinor: number; over90DaysMinor: number };
  wallets: { toppedUpMinor: number };
  stock: { lowCount: number; lowItems: { name: string; quantity: number }[]; expiringBatches: number; expiredBatches: number };
  deliveries: { delivered: number; pending: number; failed: number; cashWithDriversMinor: number };
}


/**
 * The evening message to owners. Push/in-app gets the full picture; SMS gets a compact
 * version with currency codes (symbols like ₦ would force the costly Unicode SMS encoding).
 */
export function formatDigest(s: DailySummary, businessName: string, currency: string): { title: string; body: string; sms: string } {
  const n = (minor: number) => formatMoney(minor, currency);
  const plain = (minor: number) => formatMoney(minor, currency, 'code');
  const lines: string[] = [];
  lines.push(`${s.sales.count} sales, ${n(s.sales.totalMinor)}${s.sales.voidedCount ? ` (${s.sales.voidedCount} voided)` : ''}.`);

  const mix = Object.entries(s.sales.byMethod)
    .filter(([, v]) => v > 0)
    .map(([k, v]) => `${k.replace(/_/g, ' ')} ${n(v)}`);
  if (mix.length) lines.push(`Paid by ${mix.join(', ')}.`);

  if (s.topProducts.length) {
    lines.push(`Top: ${s.topProducts.slice(0, 3).map((p) => `${p.name} (${p.quantity})`).join(', ')}.`);
  }
  if (s.registers.flaggedClosings > 0) {
    lines.push(`⚠ ${s.registers.flaggedClosings} till(s) closed with a flagged variance (net ${s.registers.netVarianceMinor < 0 ? '−' : '+'}${n(Math.abs(s.registers.netVarianceMinor))}).`);
  }
  if (s.registers.stillOpen.length > 0) {
    lines.push(`⚠ Still open: ${s.registers.stillOpen.map((r) => `${r.registerName} (${r.staffName})`).join(', ')}.`);
  }
  if (s.debt.newCreditMinor > 0 || s.debt.repaidMinor > 0) {
    lines.push(`Credit given ${n(s.debt.newCreditMinor)}, repaid ${n(s.debt.repaidMinor)}. Owed to you: ${n(s.debt.outstandingMinor)}${s.debt.over90DaysMinor ? ` (${n(s.debt.over90DaysMinor)} over 90 days)` : ''}.`);
  } else if (s.debt.outstandingMinor > 0) {
    lines.push(`Owed to you: ${n(s.debt.outstandingMinor)}.`);
  }
  if (s.wallets.toppedUpMinor > 0) lines.push(`Wallet top-ups ${n(s.wallets.toppedUpMinor)}.`);
  if (s.stock.expiredBatches > 0) lines.push(`⚠ ${s.stock.expiredBatches} batch${s.stock.expiredBatches === 1 ? '' : 'es'} expired and still on the shelf: remove and write off.`);
  if (s.stock.expiringBatches > 0) lines.push(`${s.stock.expiringBatches} batch${s.stock.expiringBatches === 1 ? '' : 'es'} expiring soon.`);
  if (s.stock.lowCount > 0) {
    lines.push(`Low stock: ${s.stock.lowItems.slice(0, 3).map((i) => `${i.name} (${i.quantity})`).join(', ')}${s.stock.lowCount > 3 ? ` +${s.stock.lowCount - 3} more` : ''}.`);
  }
  if (s.deliveries.delivered + s.deliveries.pending + s.deliveries.failed > 0) {
    lines.push(`Deliveries: ${s.deliveries.delivered} done, ${s.deliveries.pending} pending, ${s.deliveries.failed} failed.`);
  }
  if (s.deliveries.cashWithDriversMinor > 0) lines.push(`${n(s.deliveries.cashWithDriversMinor)} cash still with drivers.`);

  const smsParts = [
    `${businessName} ${s.date}: ${s.sales.count} sales ${plain(s.sales.totalMinor)}`,
    s.registers.flaggedClosings ? `${s.registers.flaggedClosings} till variance` : '',
    s.registers.stillOpen.length ? `${s.registers.stillOpen.length} till still open` : '',
    s.debt.outstandingMinor ? `owed ${plain(s.debt.outstandingMinor)}` : '',
    s.stock.lowCount ? `${s.stock.lowCount} low stock` : '',
    s.deliveries.cashWithDriversMinor ? `${plain(s.deliveries.cashWithDriversMinor)} with drivers` : '',
  ].filter(Boolean);

  return {
    title: `Today at ${businessName}: ${n(s.sales.totalMinor)} from ${s.sales.count} sale${s.sales.count === 1 ? '' : 's'}`,
    body: lines.join('\n'),
    sms: smsParts.join('; ').slice(0, 300),
  };
}
