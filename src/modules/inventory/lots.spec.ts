import { allocate, orderLots, splitCost, weightedAverage, type LotStock } from './lots';

const lot = (id: string, quantity: number, unitCost: number, received: string, expiryDate: string | null = null): LotStock => ({
  id, quantity, unitCost, expiryDate, receivedAt: new Date(`${received}T08:00:00Z`),
});
const old = lot('old', 10, 100, '2026-01-01', '2027-06-01');
const mid = lot('mid', 10, 150, '2026-03-01', '2026-12-01');
const recent = lot('new', 10, 200, '2026-06-01', '2027-01-01');
const today = '2026-09-30';

describe('orderLots', () => {
  it('batch-tracked items: first to expire first out', () => {
    expect(orderLots([old, mid, recent], { batched: true, method: 'fifo' }).map((l) => l.id)).toEqual(['mid', 'new', 'old']);
  });
  it('other items follow the costing method', () => {
    expect(orderLots([recent, old, mid], { batched: false, method: 'fifo' }).map((l) => l.id)).toEqual(['old', 'mid', 'new']);
    expect(orderLots([recent, old, mid], { batched: false, method: 'lifo' }).map((l) => l.id)).toEqual(['new', 'mid', 'old']);
  });
  it('a chosen batch goes first', () => {
    expect(orderLots([old, mid, recent], { batched: true, method: 'fifo', preferLotId: 'old' })[0]!.id).toBe('old');
  });
});

describe('allocate', () => {
  const ordered = orderLots([old, mid, recent], { batched: false, method: 'fifo' });

  it('FIFO costs the lots actually taken', () => {
    const r = allocate(15, ordered, { method: 'fifo', averageCost: 150, today, expired: 'normal' });
    expect(r.allocations).toEqual([{ lotId: 'old', quantity: 10, costMinor: 1000 }, { lotId: 'mid', quantity: 5, costMinor: 750 }]);
    expect(r.costMinor).toBe(1750);
  });

  it('weighted average costs every unit at the average', () => {
    expect(allocate(15, ordered, { method: 'weighted_average', averageCost: 150, today, expired: 'normal' }).costMinor).toBe(2250);
  });

  it('short stock: the rest is unlotted, at the average', () => {
    const r = allocate(35, ordered, { method: 'fifo', averageCost: 150, today, expired: 'normal' });
    expect(r.allocations.at(-1)).toEqual({ lotId: null, quantity: 5, costMinor: 750 });
  });

  it('online sales never take expired stock, and say how much was blocked', () => {
    const expired = lot('exp', 8, 100, '2025-01-01', '2026-09-01');
    const fresh = lot('fresh', 3, 100, '2026-05-01', '2027-01-01');
    const r = allocate(5, [expired, fresh], { method: 'fifo', averageCost: 100, today, expired: 'skip' });
    expect(r.allocations[0]).toEqual({ lotId: 'fresh', quantity: 3, costMinor: 300 });
    expect(r.blockedByExpiry).toBe(2);
  });

  it('offline sales already happened: expired lots last, and reported', () => {
    const expired = lot('exp', 8, 100, '2025-01-01', '2026-09-01');
    const fresh = lot('fresh', 3, 100, '2026-05-01', '2027-01-01');
    const r = allocate(5, [expired, fresh], { method: 'fifo', averageCost: 100, today, expired: 'last' });
    expect(r.allocations.map((a) => a.lotId)).toEqual(['fresh', 'exp']);
    expect(r.usedExpired).toBe(true);
  });
});

describe('weightedAverage and splitCost', () => {
  it('blends new stock into the average', () => {
    expect(weightedAverage(100, 10, 10, 200)).toBe(150);
    expect(weightedAverage(100, -5, 10, 200)).toBe(200); // negative stock counts as none
  });
  it('splits a cost exactly', () => {
    expect(splitCost(1000, [1, 1, 1])).toEqual([333, 333, 334]);
    expect(splitCost(1000, [1, 1, 1]).reduce((a, b) => a + b)).toBe(1000);
  });
});
