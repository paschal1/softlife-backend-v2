import type { CashMovementKind } from '../../database/database.types';

/**
 * What passed through the till in one session. Outflows are reported as positive
 * magnitudes for display; expectedCashMinor is the signed total (in minus out).
 */
export interface CashBreakdown {
  openingFloatMinor: number;
  payInsMinor: number;
  payOutsMinor: number;
  cashSalesMinor: number;
  cashRefundsMinor: number;
  walletTopUpsMinor: number;
  debtRepaymentsMinor: number;
  /** Cash collected at doors and handed in by drivers at this till. */
  deliveryCashMinor: number;
  expectedCashMinor: number;
}

/** @param signedTotals sum of signed amount_kobo per movement kind (missing kinds = 0) */
export function buildCashBreakdown(signedTotals: Partial<Record<CashMovementKind, number>>): CashBreakdown {
  const t = (kind: CashMovementKind) => signedTotals[kind] ?? 0;
  const expected = Object.values(signedTotals).reduce<number>((sum, v) => sum + (v ?? 0), 0);
  return {
    openingFloatMinor: t('opening_float'),
    payInsMinor: t('pay_in'),
    payOutsMinor: Math.abs(t('pay_out')),
    cashSalesMinor: t('cash_sale'),
    cashRefundsMinor: Math.abs(t('cash_refund')),
    walletTopUpsMinor: t('wallet_top_up'),
    debtRepaymentsMinor: t('debt_repayment'),
    deliveryCashMinor: t('delivery_cash'),
    expectedCashMinor: expected,
  };
}

export interface VarianceResult {
  /** counted − expected. Positive = over (more cash than expected), negative = short. */
  varianceMinor: number;
  flagged: boolean;
}

/**
 * EOD-02: flag when the variance, in either direction, is ABOVE the organization's threshold.
 * A threshold of 0 therefore flags any non-zero variance. Being over is flagged too:
 * unexplained extra cash usually means a sale wasn't recorded.
 */
export function evaluateVariance(expectedMinor: number, countedMinor: number, thresholdMinor: number): VarianceResult {
  const varianceMinor = countedMinor - expectedMinor;
  return { varianceMinor, flagged: Math.abs(varianceMinor) > thresholdMinor };
}
