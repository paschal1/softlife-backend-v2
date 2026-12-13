import { computeTaxes, TaxDef, taxLabel } from './taxes';

const vat = (application: 'inclusive' | 'exclusive', scope: Partial<TaxDef> = {}): TaxDef => ({
  id: 'vat', name: 'VAT', rateType: 'percent', rateBps: 750, amountMinor: null, application, scope: 'all', categories: [], productIds: [], ...scope,
});
const line = (netMinor: number, extra: { productId?: string; category?: string | null; quantity?: number } = {}) => ({
  productId: extra.productId ?? 'p', category: extra.category ?? null, quantity: extra.quantity ?? 1, netMinor,
});

describe('computeTaxes', () => {
  it('adds VAT at checkout: ₦1,000 → ₦75', () => {
    const r = computeTaxes([line(100_000)], [vat('exclusive')]);
    expect(r).toMatchObject({ addedMinor: 7_500, includedMinor: 0 });
  });

  it('extracts VAT included in the price: ₦1,000 contains ₦69.77', () => {
    const r = computeTaxes([line(100_000)], [vat('inclusive')]);
    expect(r).toMatchObject({ addedMinor: 0, includedMinor: 6_977 });
  });

  it('rounds half up per line', () => {
    expect(computeTaxes([line(10)], [vat('exclusive')]).addedMinor).toBe(1); // 0.75 → 1
    expect(computeTaxes([line(6)], [vat('exclusive')]).addedMinor).toBe(0); // 0.45 → 0
  });

  it('respects scope: medicines exempt by category, or chosen products only', () => {
    const lines = [line(100_000, { category: 'Drinks' }), line(50_000, { productId: 'drug', category: 'Medicines' })];
    const allButMedicines = vat('exclusive', { scope: 'categories', categories: ['Drinks'] });
    expect(computeTaxes(lines, [allButMedicines])).toMatchObject({ addedMinor: 7_500, lines: [{ taxableMinor: 100_000 }] });
    expect(computeTaxes(lines, [vat('exclusive', { scope: 'products', productIds: ['drug'] })]).addedMinor).toBe(3_750);
  });

  it('fixed amounts are per unit; an included one never exceeds the line', () => {
    const levy: TaxDef = { ...vat('exclusive'), id: 'levy', name: 'Levy', rateType: 'fixed', rateBps: null, amountMinor: 1_000 };
    expect(computeTaxes([line(30_000, { quantity: 3 })], [levy]).addedMinor).toBe(3_000);
    expect(computeTaxes([line(500, { quantity: 1 })], [{ ...levy, application: 'inclusive' }]).includedMinor).toBe(500);
  });

  it('skips taxes that apply to nothing, and discounted-to-zero lines', () => {
    expect(computeTaxes([line(0)], [vat('exclusive')]).lines).toEqual([]);
    expect(computeTaxes([line(100)], [vat('exclusive', { scope: 'products', productIds: ['x'] })]).lines).toEqual([]);
  });
});

describe('taxLabel', () => {
  it('names the rate', () => {
    expect(taxLabel({ name: 'VAT', rateType: 'percent', rateBps: 750, amountMinor: null }, String)).toBe('VAT 7.5%');
    expect(taxLabel({ name: 'Levy', rateType: 'fixed', rateBps: null, amountMinor: 1000 }, (m) => `₦${m / 100}`)).toBe('Levy ₦10/unit');
  });
});
