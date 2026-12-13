import { callingCode, normalizePhone } from './phone';

describe('normalizePhone', () => {
  it.each([
    ['08031234567', 'NG', '+2348031234567'],
    ['0803 123 4567', 'NG', '+2348031234567'],
    ['2348031234567', 'NG', '+2348031234567'],
    ['+234 803 123 4567', 'NG', '+2348031234567'],
    ['024 123 4567', 'GH', '+233241234567'],
    ['0712 345678', 'KE', '+254712345678'],
    ['+234 803 123 4567', 'GH', '+2348031234567'], // explicit country code always wins
  ])('%s in %s -> %s', (input, country, expected) => {
    expect(normalizePhone(input, country)).toBe(expected);
  });

  it('rejects things that cannot be phone numbers', () => {
    expect(normalizePhone('12', 'NG')).toBeNull();
    expect(normalizePhone('not a number', 'NG')).toBeNull();
  });
});

describe('callingCode', () => {
  it('knows country calling codes', () => {
    expect(callingCode('NG')).toBe('234');
    expect(callingCode('ke')).toBe('254');
    expect(callingCode('ZZ')).toBeNull();
  });
});
