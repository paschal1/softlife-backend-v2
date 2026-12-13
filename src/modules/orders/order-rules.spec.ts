import { breakdownError, canMove, depositRequired, isLate, jobProfit, lineError, lineTotal, paymentStatus, statusFromStages } from './order-rules';

describe('breakdownError', () => {
  it('sizes must add up to the quantity', () => {
    expect(breakdownError(50, [{ label: 'S', quantity: 10 }, { label: 'M', quantity: 25 }, { label: 'L', quantity: 15 }])).toBeNull();
    expect(breakdownError(50, [{ label: 'S', quantity: 10 }, { label: 'M', quantity: 25 }])).toBe('The sizes add up to 35, but the quantity is 50');
  });
  it('rejects blank and repeated names; no breakdown is fine', () => {
    expect(breakdownError(2, [{ label: 'M', quantity: 1 }, { label: ' m ', quantity: 1 }])).toBe('"m" appears twice');
    expect(breakdownError(1, [{ label: ' ', quantity: 1 }])).toBe('Each size or colour needs a name');
    expect(breakdownError(5, undefined)).toBeNull();
  });
});

describe('money', () => {
  it('line totals and discounts', () => {
    expect(lineTotal({ quantity: 50, unitPriceMinor: 350_000, discountMinor: 500_000 })).toBe(17_000_000);
    expect(lineError({ quantity: 1, unitPriceMinor: 100, discountMinor: 101 })).not.toBeNull();
  });
  it('deposit rounds up and never exceeds the total', () => {
    expect(depositRequired(1_000_001, 50)).toBe(500_001);
    expect(depositRequired(100, 150)).toBe(100);
    expect(depositRequired(0, 50)).toBe(0);
  });
  it('payment status', () => {
    expect(paymentStatus(1000, 0, 500)).toBe('unpaid');
    expect(paymentStatus(1000, 500, 500)).toBe('deposit_paid');
    expect(paymentStatus(1000, 300, 500)).toBe('part_paid');
    expect(paymentStatus(1000, 1000, 500)).toBe('paid');
    expect(paymentStatus(1000, 1200, 500)).toBe('overpaid');
  });
  it('job profit', () => expect(jobProfit(1_000_000, 50_000, 0, 400_000)).toBe(550_000));
});

describe('status', () => {
  it('only sensible moves', () => {
    expect(canMove('quote', 'confirmed')).toBe(true);
    expect(canMove('quote', 'delivered')).toBe(false);
    expect(canMove('delivered', 'cancelled')).toBe(false);
    expect(canMove('ready', 'in_production')).toBe(true); // rework
  });
  it('follows its stages', () => {
    const s = (...x: ('pending' | 'in_progress' | 'done' | 'skipped')[]) => x.map((status) => ({ status }));
    expect(statusFromStages('confirmed', s('pending', 'pending'))).toBe('confirmed');
    expect(statusFromStages('confirmed', s('done', 'pending'))).toBe('in_production');
    expect(statusFromStages('in_production', s('done', 'skipped'))).toBe('ready');
    expect(statusFromStages('ready', s('done', 'in_progress'))).toBe('in_production');
    expect(statusFromStages('delivered', s('pending'))).toBe('delivered');
    expect(statusFromStages('quote', s('done'))).toBe('quote');
  });
  it('late means past due and not yet ready', () => {
    expect(isLate('2026-12-01', 'in_production', '2026-12-12')).toBe(true);
    expect(isLate('2026-12-01', 'ready', '2026-12-12')).toBe(false);
    expect(isLate(null, 'confirmed', '2026-12-12')).toBe(false);
  });
});
