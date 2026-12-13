/**
 * What is owed to a supplier, bill by bill. Payments and return credits settle the oldest
 * bills first, so "overdue" is always about the oldest unpaid money. Pure.
 */
export interface Bill {
  id: string;
  amountMinor: number;
  /** 'YYYY-MM-DD' or null */
  dueDate: string | null;
  occurredAt: Date;
}

export interface OpenBill extends Bill {
  outstandingMinor: number;
  /** Days past due on `today`; 0 when not due or no due date. */
  daysOverdue: number;
}

export function openBills(bills: Bill[], settledMinor: number, today: string): { open: OpenBill[]; balanceMinor: number; overdueMinor: number; creditMinor: number } {
  const ordered = [...bills].sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime() || a.id.localeCompare(b.id));
  let left = settledMinor;
  const open: OpenBill[] = [];
  for (const b of ordered) {
    const applied = Math.min(left, b.amountMinor);
    left -= applied;
    const outstanding = b.amountMinor - applied;
    if (outstanding === 0) continue;
    const days = b.dueDate ? Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${b.dueDate}T00:00:00Z`)) / 86_400_000) : 0;
    open.push({ ...b, outstandingMinor: outstanding, daysOverdue: Math.max(0, days) });
  }
  const balance = open.reduce((s, b) => s + b.outstandingMinor, 0);
  return {
    open,
    balanceMinor: balance - left, // left > 0 = we paid ahead: a credit with the supplier
    overdueMinor: open.filter((b) => b.daysOverdue > 0).reduce((s, b) => s + b.outstandingMinor, 0),
    creditMinor: left,
  };
}
