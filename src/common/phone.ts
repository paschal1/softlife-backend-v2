import { getCountryCallingCode, parsePhoneNumberFromString, type CountryCode } from 'libphonenumber-js';

/**
 * Turns whatever someone typed into one international form (E.164), using the business's
 * country for local formats: "0803 123 4567" in NG and "+234 803 123 4567" are the same
 * login; "024 123 4567" in GH becomes +233241234567. Returns null if it can't be a number.
 */
export function normalizePhone(input: string, country: string): string | null {
  const text = input.trim();
  const direct = parse(text, country.toUpperCase() as CountryCode);
  if (direct) return direct;
  // An international number typed without its "+", e.g. "2348031234567".
  const digits = text.replace(/\D/g, '');
  return digits.length >= 8 ? parse(`+${digits}`) : null;
}

/** "NG" -> "234". Null for unknown country codes. */
export function callingCode(country: string): string | null {
  try {
    return getCountryCallingCode(country.toUpperCase() as CountryCode);
  } catch {
    return null;
  }
}

function parse(text: string, country?: CountryCode): string | null {
  try {
    const parsed = parsePhoneNumberFromString(text, country);
    return parsed?.isPossible() ? parsed.number : null;
  } catch {
    return null;
  }
}
