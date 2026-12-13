/**
 * Money is always an integer number of MINOR UNITS of the business's currency: kobo for NGN,
 * pesewas for GHS, cents for KES/ZAR/USD, and whole units for currencies with no minor unit
 * (XOF, UGX). The database columns are named *_kobo for historical reasons; they hold minor
 * units of the organization's currency like everything else.
 */

const digitsCache = new Map<string, number>();

/** Decimal places of a currency (NGN 2, XOF 0, KWD 3). */
export function minorDigits(currency: string): number {
  const cached = digitsCache.get(currency);
  if (cached !== undefined) return cached;
  let digits = 2;
  try {
    digits = new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits ?? 2;
  } catch {
    /* unknown code: assume 2 */
  }
  digitsCache.set(currency, digits);
  return digits;
}

/**
 * 350000 minor units of NGN -> "₦3,500.00" (symbol) or "NGN 3,500.00" (code).
 * Use 'code' wherever the glyph may not render: SMS, thermal printers, PDFs.
 */
export function formatMoney(minor: number, currency: string, display: 'symbol' | 'code' = 'symbol'): string {
  const digits = minorDigits(currency);
  try {
    return new Intl.NumberFormat('en', {
      style: 'currency',
      currency,
      currencyDisplay: display === 'symbol' ? 'narrowSymbol' : 'code',
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    })
      .format(minor / 10 ** digits)
      .replace(/\u00a0/g, ' ');
  } catch {
    return `${currency} ${formatAmount(minor, currency)}`;
  }
}

/** The number alone, for receipt columns: 350000 NGN -> "3,500.00". */
export function formatAmount(minor: number, currency: string): string {
  const digits = minorDigits(currency);
  return new Intl.NumberFormat('en', { minimumFractionDigits: digits, maximumFractionDigits: digits }).format(minor / 10 ** digits);
}

/** Is this an ISO 4217 code this runtime knows? */
export function isKnownCurrency(code: string): boolean {
  return Intl.supportedValuesOf('currency').includes(code);
}

/**
 * Events and audit entries recorded before the rename used keys like "totalKobo".
 * Readers call this so old entries display exactly like new ones ("totalMinor").
 */
export function withMinorKeys<T extends Record<string, unknown>>(obj: T | null): T | null {
  if (!obj) return obj;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (key.endsWith('Kobo')) {
      const renamed = `${key.slice(0, -4)}Minor`;
      if (!(renamed in obj)) out[renamed] = value; // a real ...Minor key wins over its legacy twin
    } else {
      out[key] = value;
    }
  }
  return out as T;
}
