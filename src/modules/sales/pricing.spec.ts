import { decideCredit, planPayments, priceSale, PricedProduct, PricingError } from './pricing';

const water: PricedProduct = { id: 'w', name: 'Pure Water (Bag)', unit: 'bag', sellingPriceMinor: 30_000, wholesalePriceMinor: 25_000 };
const soap: PricedProduct = { id: 's', name: 'Soap', unit: 'piece', sellingPriceMinor: 50_000, wholesalePriceMinor: null };
const catalog = new Map([water, soap].map((p) => [p.id, p]));

describe('priceSale', () => {
  it('prices a retail sale', () => {
    const s = priceSale([{ productId: 'w', quantity: 10 }, { productId: 's', quantity: 2 }], catalog, 'walk_in');
    expect(s.subtotalMinor).toBe(300_000 + 100_000);
    expect(s.totalMinor).toBe(400_000);
    expect(s.lines.map((l) => l.lineNo)).toEqual([1, 2]);
  });

  it('uses wholesale prices on wholesale orders, falling back to retail where none is set', () => {
    const s = priceSale([{ productId: 'w', quantity: 100 }, { productId: 's', quantity: 1 }], catalog, 'wholesale');
    expect(s.lines[0]!.unitPriceMinor).toBe(25_000);
    expect(s.lines[1]!.unitPriceMinor).toBe(50_000);
  });

  it('applies line discounts', () => {
    const s = priceSale([{ productId: 'w', quantity: 10, discountMinor: 20_000 }], catalog, 'walk_in');
    expect(s.discountMinor).toBe(20_000);
    expect(s.totalMinor).toBe(280_000);
    expect(s.lines[0]!.lineTotalMinor).toBe(280_000);
  });

  it('honours the price an offline till charged, keeping the catalogue price for comparison', () => {
    const s = priceSale([{ productId: 'w', quantity: 2, unitPriceMinor: 28_000 }], catalog, 'walk_in');
    expect(s.lines[0]).toMatchObject({ unitPriceMinor: 28_000, catalogPriceMinor: 30_000, lineTotalMinor: 56_000 });
  });

  it('rejects a discount bigger than the line, unknown products and bad quantities', () => {
    expect(() => priceSale([{ productId: 'w', quantity: 1, discountMinor: 30_001 }], catalog, 'walk_in')).toThrow(PricingError);
    expect(() => priceSale([{ productId: 'x', quantity: 1 }], catalog, 'walk_in')).toThrow(PricingError);
    expect(() => priceSale([{ productId: 'w', quantity: 0 }], catalog, 'walk_in')).toThrow(PricingError);
    expect(() => priceSale([], catalog, 'walk_in')).toThrow(PricingError);
  });
});

describe('planPayments', () => {
  it('splits across methods (POS-03)', () => {
    const plan = planPayments(1_000_000, [
      { method: 'cash', amountMinor: 300_000 },
      { method: 'transfer', amountMinor: 200_000, reference: 'TRF1' },
      { method: 'wallet', amountMinor: 100_000 },
      { method: 'credit', amountMinor: 400_000 },
    ]);
    expect(plan).toEqual({ paidMinor: 600_000, creditMinor: 400_000, codMinor: 0, cashMinor: 300_000, walletMinor: 100_000, changeMinor: 0 });
  });

  it('computes change from cash tendered', () => {
    expect(planPayments(450_000, [{ method: 'cash', amountMinor: 450_000, tenderedMinor: 500_000 }]).changeMinor).toBe(50_000);
  });

  it('requires payments to equal the total exactly', () => {
    expect(() => planPayments(100_000, [{ method: 'cash', amountMinor: 90_000 }])).toThrow(/short/);
    expect(() => planPayments(100_000, [{ method: 'cash', amountMinor: 110_000 }])).toThrow(/tenderedMinor/);
  });

  it('requires a transfer reference and rejects tendered amounts on non-cash', () => {
    expect(() => planPayments(100, [{ method: 'transfer', amountMinor: 100 }])).toThrow(/reference/);
    expect(() => planPayments(100, [{ method: 'card', amountMinor: 100, tenderedMinor: 200 }])).toThrow(/cash/);
  });

  it('allows several transfers or card payments but only one cash, wallet or credit line', () => {
    expect(() =>
      planPayments(300, [
        { method: 'transfer', amountMinor: 100, reference: 'A' },
        { method: 'transfer', amountMinor: 200, reference: 'B' },
      ]),
    ).not.toThrow();
    expect(() => planPayments(300, [{ method: 'cash', amountMinor: 100 }, { method: 'cash', amountMinor: 200 }])).toThrow(/Combine/);
  });

  it('separates pay-on-delivery from what is paid now', () => {
    const plan = planPayments(500_000, [
      { method: 'transfer', amountMinor: 100_000, reference: 'DEPOSIT' },
      { method: 'pay_on_delivery', amountMinor: 400_000 },
    ]);
    expect(plan.paidMinor).toBe(100_000);
    expect(plan.codMinor).toBe(400_000);
  });

  it('accepts a free (zero-total) sale with no payments', () => {
    expect(planPayments(0, []).paidMinor).toBe(0);
  });
});

describe('decideCredit (DEBT-02)', () => {
  it('allows credit within the limit, or with no limit', () => {
    expect(decideCredit(200_000, 300_000, 500_000, 'hard')).toEqual({ outcome: 'ok' });
    expect(decideCredit(9_999_999, 1, null, 'hard')).toEqual({ outcome: 'ok' });
  });

  it('asks for a manager in soft mode and blocks in hard mode', () => {
    expect(decideCredit(400_000, 200_000, 500_000, 'soft')).toEqual({ outcome: 'needs_approval', limitMinor: 500_000, projectedMinor: 600_000 });
    expect(decideCredit(400_000, 200_000, 500_000, 'hard').outcome).toBe('blocked');
  });

  it('ignores the limit when no credit is used', () => {
    expect(decideCredit(9_999_999, 0, 100, 'hard')).toEqual({ outcome: 'ok' });
  });
});
