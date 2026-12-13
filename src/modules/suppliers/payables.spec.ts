import { openBills } from './payables';

const bill = (id: string, amountMinor: number, dueDate: string | null, day: string) => ({ id, amountMinor, dueDate, occurredAt: new Date(`${day}T10:00:00Z`) });

describe('openBills', () => {
  const bills = [bill('b2', 50_000, '2026-10-15', '2026-09-15'), bill('b1', 30_000, '2026-09-30', '2026-09-01')];

  it('payments settle the oldest bill first', () => {
    const r = openBills(bills, 40_000, '2026-10-01');
    expect(r.open.map((b) => [b.id, b.outstandingMinor])).toEqual([['b2', 40_000]]);
    expect(r.balanceMinor).toBe(40_000);
    expect(r.overdueMinor).toBe(0);
  });

  it('shows what is overdue', () => {
    const r = openBills(bills, 10_000, '2026-10-05');
    expect(r.open[0]).toMatchObject({ id: 'b1', outstandingMinor: 20_000, daysOverdue: 5 });
    expect(r.overdueMinor).toBe(20_000);
  });

  it('paying ahead leaves a credit', () => {
    const r = openBills(bills, 100_000, '2026-10-05');
    expect(r).toMatchObject({ open: [], balanceMinor: -20_000, creditMinor: 20_000 });
  });
});
