import { formatAmount, formatMoney, minorDigits, withMinorKeys } from './money';

describe('money', () => {
  it('knows each currency\'s minor units', () => {
    expect(minorDigits('NGN')).toBe(2);
    expect(minorDigits('XOF')).toBe(0);
    expect(minorDigits('KWD')).toBe(3);
  });

  it('formats with symbol or code', () => {
    expect(formatMoney(350_000, 'NGN')).toBe('₦3,500.00');
    expect(formatMoney(350_000, 'NGN', 'code')).toBe('NGN 3,500.00');
    expect(formatMoney(350_000, 'GHS')).toBe('GH₵3,500.00');
    expect(formatMoney(350_000, 'XOF', 'code')).toBe('XOF 350,000');
    expect(formatMoney(-5_000, 'NGN')).toBe('-₦50.00');
  });

  it('formats bare amounts for receipt columns', () => {
    expect(formatAmount(123_456, 'NGN')).toBe('1,234.56');
    expect(formatAmount(123_456, 'UGX')).toBe('123,456');
  });

  it('reads legacy *Kobo keys as *Minor', () => {
    expect(withMinorKeys({ amountKobo: 7, other: 1 })).toEqual({ amountMinor: 7, other: 1 });
    expect(withMinorKeys({ amountKobo: 7, amountMinor: 9 })).toEqual({ amountMinor: 9 });
  });
});
