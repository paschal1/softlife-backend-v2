/**
 * Stock count arithmetic. Pure.
 *
 * A line is counted at a moment; sales and receipts keep happening. The stock there at that
 * moment was (stock now − movements since). The correction posted is counted minus that, so
 * shops never need to close to count.
 */
export function countCorrection(counted: number, quantityNow: number, movementsSinceCounted: number): number {
  return counted - (quantityNow - movementsSinceCounted);
}

/** What the system expected at the moment the line was counted. */
export function expectedWhenCounted(quantityNow: number, movementsSinceCounted: number): number {
  return quantityNow - movementsSinceCounted;
}

/** Purchase order status from its lines after a delivery. */
export function purchaseOrderStatusAfterReceipt(lines: { quantity: number; received: number }[]): 'sent' | 'partially_received' | 'received' {
  if (lines.every((l) => l.received >= l.quantity)) return 'received';
  return lines.some((l) => l.received > 0) ? 'partially_received' : 'sent';
}
