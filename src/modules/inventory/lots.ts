import type { CostingMethod } from '../../database/database.types';

/**
 * Which lots stock leaves from, and what it costs. Pure.
 *
 * Physical order: batch-tracked items go first-expiry-first-out (FEFO); other items follow the
 * costing method's order (LIFO newest first, otherwise oldest first).
 * Cost: weighted average uses the product's running average; FIFO and LIFO use the cost of the
 * lots actually taken. For batch-tracked items under FIFO/LIFO that is the cost of the batches
 * really sold (specific identification), since FEFO decides which units leave.
 */
export interface LotStock {
  id: string;
  quantity: number;
  /** 'YYYY-MM-DD' or null */
  expiryDate: string | null;
  receivedAt: Date;
  /** minor units per base unit */
  unitCost: number;
}

export interface Allocation {
  /** null = no lot left to take from (stock was already short): costed at the average. */
  lotId: string | null;
  quantity: number;
  costMinor: number;
}

export interface AllocationResult {
  allocations: Allocation[];
  costMinor: number;
  /** Units that could only have come from expired lots, which this movement may not use. */
  blockedByExpiry: number;
  /** Expired lots were used (offline sales that already happened). */
  usedExpired: boolean;
}

export const isExpired = (lot: { expiryDate: string | null }, today: string) => lot.expiryDate !== null && lot.expiryDate < today;

export function orderLots(lots: LotStock[], opts: { batched: boolean; method: CostingMethod; preferLotId?: string | null }): LotStock[] {
  const byReceived = (a: LotStock, b: LotStock) => a.receivedAt.getTime() - b.receivedAt.getTime() || a.id.localeCompare(b.id);
  const sorted = [...lots].sort((a, b) => {
    if (opts.batched) {
      if (a.expiryDate !== b.expiryDate) {
        if (a.expiryDate === null) return 1;
        if (b.expiryDate === null) return -1;
        return a.expiryDate < b.expiryDate ? -1 : 1;
      }
      return byReceived(a, b);
    }
    return opts.method === 'lifo' ? -byReceived(a, b) : byReceived(a, b);
  });
  if (!opts.preferLotId) return sorted;
  return [...sorted.filter((l) => l.id === opts.preferLotId), ...sorted.filter((l) => l.id !== opts.preferLotId)];
}

/**
 * Takes `quantity` from lots already in picking order.
 * expired: 'skip'   = never from expired lots (online sales, transfers); shortfall reported in blockedByExpiry
 *          'last'   = expired lots only after every other (offline sales: it already happened)
 *          'normal' = in order, expired or not (write-offs, returns, counts)
 */
export function allocate(
  quantity: number,
  ordered: LotStock[],
  opts: { method: CostingMethod; averageCost: number; today: string; expired: 'skip' | 'last' | 'normal'; preferLotId?: string | null },
): AllocationResult {
  const costOf = (lot: LotStock | null, q: number) =>
    Math.round(q * (opts.method === 'weighted_average' || !lot ? opts.averageCost : lot.unitCost));

  const fresh = ordered.filter((l) => opts.expired === 'normal' || !isExpired(l, opts.today) || l.id === opts.preferLotId);
  const stale = ordered.filter((l) => !fresh.includes(l));
  const sequence = opts.expired === 'last' ? [...fresh, ...stale] : fresh;

  const allocations: Allocation[] = [];
  let remaining = quantity;
  let usedExpired = false;
  for (const lot of sequence) {
    if (remaining === 0) break;
    const take = Math.min(remaining, lot.quantity);
    if (take <= 0) continue;
    allocations.push({ lotId: lot.id, quantity: take, costMinor: costOf(lot, take) });
    if (isExpired(lot, opts.today)) usedExpired = true;
    remaining -= take;
  }

  let blockedByExpiry = 0;
  if (remaining > 0 && opts.expired === 'skip') {
    blockedByExpiry = Math.min(remaining, stale.reduce((s, l) => s + l.quantity, 0));
  }
  if (remaining > 0) allocations.push({ lotId: null, quantity: remaining, costMinor: costOf(null, remaining) });

  return { allocations, costMinor: allocations.reduce((s, a) => s + a.costMinor, 0), blockedByExpiry, usedExpired };
}

/** New weighted average after receiving `quantity` at `unitCost`. Stock below zero counts as zero. */
export function weightedAverage(average: number, onHand: number, quantity: number, unitCost: number): number {
  const held = Math.max(0, onHand);
  if (held + quantity <= 0) return unitCost;
  return (average * held + unitCost * quantity) / (held + quantity);
}

/** Splits a total cost across lines in proportion to their quantities, exactly (remainder to the last). */
export function splitCost(total: number, quantities: number[]): number[] {
  const sum = quantities.reduce((s, q) => s + q, 0);
  if (sum === 0) return quantities.map(() => 0);
  let given = 0;
  return quantities.map((q, i) => {
    if (i === quantities.length - 1) return total - given;
    const part = Math.round((total * q) / sum);
    given += part;
    return part;
  });
}
