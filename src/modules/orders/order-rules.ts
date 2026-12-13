/**
 * Rules for made-to-order work (printing, branding, embroidery). Pure; money in minor units.
 */
export type OrderStatus = 'quote' | 'confirmed' | 'in_production' | 'ready' | 'delivered' | 'cancelled';
export type StageStatus = 'pending' | 'in_progress' | 'done' | 'skipped';
export type PaymentStatus = 'unpaid' | 'deposit_paid' | 'part_paid' | 'paid' | 'overpaid';

export interface BreakdownEntry {
  label: string;
  quantity: number;
}

/** 50 polos as 10 S + 25 M + 15 L: the sizes must add up to the quantity ordered. */
export function breakdownError(quantity: number, breakdown: BreakdownEntry[] | undefined): string | null {
  if (!breakdown || breakdown.length === 0) return null;
  const labels = new Set<string>();
  let sum = 0;
  for (const b of breakdown) {
    const label = b.label.trim().toLowerCase();
    if (!label) return 'Each size or colour needs a name';
    if (labels.has(label)) return `"${b.label.trim()}" appears twice`;
    labels.add(label);
    sum += b.quantity;
  }
  return sum === quantity ? null : `The sizes add up to ${sum}, but the quantity is ${quantity}`;
}

export interface OrderLineInput {
  quantity: number;
  unitPriceMinor: number;
  discountMinor?: number;
}

export function lineTotal(l: OrderLineInput): number {
  return l.quantity * l.unitPriceMinor - (l.discountMinor ?? 0);
}

export function lineError(l: OrderLineInput): string | null {
  if ((l.discountMinor ?? 0) > l.quantity * l.unitPriceMinor) return 'A discount cannot be more than the line';
  return null;
}

/** The deposit asked before work starts: a percentage of the total, rounded up to the minor unit. */
export function depositRequired(totalMinor: number, percent: number): number {
  return Math.min(totalMinor, Math.ceil((totalMinor * percent) / 100));
}

export function paymentStatus(totalMinor: number, paidMinor: number, depositMinor: number): PaymentStatus {
  if (paidMinor <= 0) return 'unpaid';
  if (paidMinor > totalMinor) return 'overpaid';
  if (paidMinor === totalMinor) return 'paid';
  return paidMinor >= depositMinor ? (depositMinor > 0 ? 'deposit_paid' : 'part_paid') : 'part_paid';
}

const TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  quote: ['confirmed', 'cancelled'],
  confirmed: ['in_production', 'ready', 'cancelled'],
  in_production: ['ready', 'cancelled'],
  ready: ['delivered', 'in_production', 'cancelled'],
  delivered: [],
  cancelled: [],
};

export const canMove = (from: OrderStatus, to: OrderStatus) => TRANSITIONS[from].includes(to);

/** Where the order stands, given its stages. All finished = ready; any started or finished = in production. */
export function statusFromStages(current: OrderStatus, stages: { status: StageStatus }[]): OrderStatus {
  if (!['confirmed', 'in_production', 'ready'].includes(current) || stages.length === 0) return current;
  if (stages.every((s) => s.status === 'done' || s.status === 'skipped')) return 'ready';
  if (stages.some((s) => s.status === 'in_progress' || s.status === 'done')) return 'in_production';
  return 'confirmed';
}

export function isLate(dueDate: string | null, status: OrderStatus, today: string): boolean {
  return dueDate !== null && dueDate < today && !['delivered', 'cancelled', 'ready'].includes(status);
}

/** Profit on a job: what the customer paid for the work (tax excluded) minus materials used. */
export function jobProfit(subtotalMinor: number, discountMinor: number, taxIncludedMinor: number, materialsMinor: number): number {
  return subtotalMinor - discountMinor - taxIncludedMinor - materialsMinor;
}
