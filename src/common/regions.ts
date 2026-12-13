import { BadRequestException } from '@nestjs/common';
import { isKnownCurrency } from './money';
import { callingCode } from './phone';

/**
 * Sensible defaults so a business only has to pick its country at signup. Countries with a
 * single timezone are listed; anywhere else (US, Brazil...) the currency and timezone are
 * simply asked for. Nothing else in SoftLife is tied to one country.
 */
const DEFAULTS: Record<string, { currency: string; timezone: string }> = {
  NG: { currency: 'NGN', timezone: 'Africa/Lagos' },
  GH: { currency: 'GHS', timezone: 'Africa/Accra' },
  KE: { currency: 'KES', timezone: 'Africa/Nairobi' },
  ZA: { currency: 'ZAR', timezone: 'Africa/Johannesburg' },
  UG: { currency: 'UGX', timezone: 'Africa/Kampala' },
  TZ: { currency: 'TZS', timezone: 'Africa/Dar_es_Salaam' },
  RW: { currency: 'RWF', timezone: 'Africa/Kigali' },
  ET: { currency: 'ETB', timezone: 'Africa/Addis_Ababa' },
  ZM: { currency: 'ZMW', timezone: 'Africa/Lusaka' },
  CM: { currency: 'XAF', timezone: 'Africa/Douala' },
  CI: { currency: 'XOF', timezone: 'Africa/Abidjan' },
  SN: { currency: 'XOF', timezone: 'Africa/Dakar' },
  BJ: { currency: 'XOF', timezone: 'Africa/Porto-Novo' },
  TG: { currency: 'XOF', timezone: 'Africa/Lome' },
  EG: { currency: 'EGP', timezone: 'Africa/Cairo' },
  MA: { currency: 'MAD', timezone: 'Africa/Casablanca' },
  GB: { currency: 'GBP', timezone: 'Europe/London' },
};

export interface Region {
  countryCode: string;
  currency: string;
  timezone: string;
}

export function resolveRegion(countryCode: string, currency?: string, timezone?: string): Region {
  const country = countryCode.toUpperCase();
  if (!callingCode(country)) throw new BadRequestException(`Unknown country code "${countryCode}"`);

  const defaults = DEFAULTS[country];
  const cur = (currency ?? defaults?.currency)?.toUpperCase();
  const tz = timezone ?? defaults?.timezone;
  if (!cur || !tz) {
    throw new BadRequestException(`Please choose the currency and timezone for a business in ${country}`);
  }
  if (!isKnownCurrency(cur)) throw new BadRequestException(`Unknown currency "${cur}"`);
  if (!isValidTimezone(tz)) throw new BadRequestException(`Unknown timezone "${tz}"`);
  return { countryCode: country, currency: cur, timezone: tz };
}

export function isValidTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}
