/**
 * Tax arithmetic. Pure; all amounts are integer minor units; rounding is half-up to the minor
 * unit, per line, per tax.
 *
 *   added at checkout (exclusive):  tax = net × rate            (customer pays net + tax)
 *   included in prices (inclusive): tax = net − net ÷ (1 + rate) (customer pays net; tax is inside it)
 *   fixed amounts are per unit sold; an included fixed amount can't exceed the line.
 *
 * Several included taxes on one line are each extracted from the full line independently
 * (the usual case is a single VAT).
 */
export interface TaxDef {
  id: string;
  name: string;
  rateType: 'percent' | 'fixed';
  /** percent in basis points: 750 = 7.5% */
  rateBps: number | null;
  /** fixed amount per unit, minor units */
  amountMinor: number | null;
  application: 'inclusive' | 'exclusive';
  scope: 'all' | 'categories' | 'products';
  categories: string[];
  productIds: string[];
}

export interface TaxableLine {
  productId: string;
  category: string | null;
  quantity: number;
  /** After the line discount. */
  netMinor: number;
}

export interface TaxLine {
  taxId: string;
  name: string;
  rateType: 'percent' | 'fixed';
  rateBps: number | null;
  amountMinor: number | null;
  application: 'inclusive' | 'exclusive';
  taxableMinor: number;
  taxMinor: number;
}

export interface TaxResult {
  lines: TaxLine[];
  /** Added on top of prices (goes into the total). */
  addedMinor: number;
  /** Already inside prices (shown on receipts, not added). */
  includedMinor: number;
}

export function appliesTo(tax: TaxDef, line: TaxableLine): boolean {
  if (tax.scope === 'all') return true;
  if (tax.scope === 'categories') return line.category !== null && tax.categories.includes(line.category);
  return tax.productIds.includes(line.productId);
}

export function taxOnLine(tax: TaxDef, line: TaxableLine): number {
  if (line.netMinor <= 0) return 0;
  if (tax.rateType === 'fixed') {
    const amount = (tax.amountMinor ?? 0) * line.quantity;
    return tax.application === 'inclusive' ? Math.min(amount, line.netMinor) : amount;
  }
  const bps = tax.rateBps ?? 0;
  return tax.application === 'exclusive'
    ? Math.round((line.netMinor * bps) / 10_000)
    : line.netMinor - Math.round((line.netMinor * 10_000) / (10_000 + bps));
}

export function computeTaxes(lines: TaxableLine[], taxes: TaxDef[]): TaxResult {
  const out: TaxLine[] = [];
  for (const tax of taxes) {
    let taxable = 0;
    let amount = 0;
    for (const line of lines) {
      if (!appliesTo(tax, line)) continue;
      taxable += line.netMinor;
      amount += taxOnLine(tax, line);
    }
    if (taxable === 0 && amount === 0) continue;
    out.push({
      taxId: tax.id,
      name: tax.name,
      rateType: tax.rateType,
      rateBps: tax.rateBps,
      amountMinor: tax.amountMinor,
      application: tax.application,
      taxableMinor: taxable,
      taxMinor: amount,
    });
  }
  return {
    lines: out,
    addedMinor: out.filter((t) => t.application === 'exclusive').reduce((s, t) => s + t.taxMinor, 0),
    includedMinor: out.filter((t) => t.application === 'inclusive').reduce((s, t) => s + t.taxMinor, 0),
  };
}

/** "VAT 7.5%" or "Levy ₦10.00/unit" style label; `money` formats fixed amounts. */
export function taxLabel(t: { name: string; rateType: string; rateBps: number | null; amountMinor: number | null }, money: (m: number) => string): string {
  if (t.rateType === 'percent') return `${t.name} ${((t.rateBps ?? 0) / 100).toString()}%`;
  return `${t.name} ${money(t.amountMinor ?? 0)}/unit`;
}
