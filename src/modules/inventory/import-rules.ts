import { ITEM_TYPES, type ItemType } from '../../database/database.types';

/**
 * Reading spreadsheet cells the way people actually type them. Pure.
 * Money is in normal units ("4,200.50", "₦4200") and converted to minor units here.
 */
export function parseAmount(text: string, digits: number): number | null | 'invalid' {
  const t = text.replace(/[^\d.\-]/g, '');
  if (text.trim() === '') return null;
  if (!/^\d+(\.\d+)?$/.test(t)) return 'invalid';
  return Math.round(Number(t) * 10 ** digits);
}

export function parseWhole(text: string): number | null | 'invalid' {
  const t = text.replace(/,/g, '').trim();
  if (t === '') return null;
  return /^\d+$/.test(t) ? Number(t) : 'invalid';
}

export function parseBool(text: string): boolean | null | 'invalid' {
  const t = text.trim().toLowerCase();
  if (t === '') return null;
  if (['yes', 'y', 'true', '1'].includes(t)) return true;
  if (['no', 'n', 'false', '0'].includes(t)) return false;
  return 'invalid';
}

/** YYYY-MM-DD, or DD/MM/YYYY as commonly written in Nigeria. Must be a real date. */
export function parseDate(text: string): string | null | 'invalid' {
  const t = text.trim();
  if (t === '') return null;
  let y: number, m: number, d: number;
  let match = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(t);
  if (match) [y, m, d] = [Number(match[1]), Number(match[2]), Number(match[3])];
  else if ((match = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/.exec(t))) [d, m, y] = [Number(match[1]), Number(match[2]), Number(match[3])];
  else return 'invalid';
  const date = new Date(Date.UTC(y, m - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) return 'invalid';
  return date.toISOString().slice(0, 10);
}

const TYPE_WORDS: Record<string, ItemType> = {
  raw: 'raw_material', 'raw material': 'raw_material', raw_material: 'raw_material',
  intermediate: 'intermediate', 'semi-finished': 'intermediate',
  finished: 'finished', 'finished product': 'finished', 'finished good': 'finished',
  resale: 'resale', goods: 'resale', 'resale goods': 'resale',
  returnable: 'returnable', container: 'returnable', 'returnable container': 'returnable',
  service: 'service',
};

export function parseItemType(text: string): ItemType | null | 'invalid' {
  const t = text.trim().toLowerCase();
  if (t === '') return null;
  return TYPE_WORDS[t] ?? ((ITEM_TYPES as readonly string[]).includes(t) ? (t as ItemType) : 'invalid');
}

export interface ItemRow {
  name: string;
  itemType: ItemType | null;
  category: string | null;
  sku: string | null;
  barcode: string | null;
  unit: string | null;
  priceMinor: number | null;
  wholesalePriceMinor: number | null;
  costMinor: number | null;
  tracksStock: boolean | null;
  tracksBatches: boolean | null;
  reorderLevel: number | null;
  expiryWarningDays: number | null;
  pack: { name: string; factor: number; priceMinor: number | null; barcode: string | null } | null;
}

/** Checks one Items row. `digits` = the currency's decimal places. */
export function readItemRow(r: Record<string, string>, digits: number): { value: ItemRow | null; errors: string[] } {
  const errors: string[] = [];
  const amount = (key: string, label: string) => {
    const v = parseAmount(r[key] ?? '', digits);
    if (v === 'invalid') errors.push(`${label} must be a number`);
    return v === 'invalid' ? null : v;
  };
  const whole = (key: string, label: string) => {
    const v = parseWhole(r[key] ?? '');
    if (v === 'invalid') errors.push(`${label} must be a whole number`);
    return v === 'invalid' ? null : v;
  };
  const bool = (key: string, label: string) => {
    const v = parseBool(r[key] ?? '');
    if (v === 'invalid') errors.push(`${label} must be yes or no`);
    return v === 'invalid' ? null : v;
  };
  const text = (key: string) => (r[key] ?? '').trim() || null;

  const name = text('name');
  if (!name) errors.push('Name is required');
  const itemType = parseItemType(r.type ?? '');
  if (itemType === 'invalid') errors.push('Type must be raw material, intermediate, finished, resale, returnable or service');

  const packName = text('pack_name');
  const packFactor = whole('pack_size', 'Pack size');
  if (packName && (packFactor === null || packFactor < 2)) errors.push('Pack size must be 2 or more (how many base units in one pack)');
  if (!packName && packFactor !== null) errors.push('Give the pack a name (e.g. carton)');

  const value: ItemRow = {
    name: name ?? '',
    itemType: itemType === 'invalid' ? null : itemType,
    category: text('category'),
    sku: text('sku'),
    barcode: text('barcode'),
    unit: text('unit'),
    priceMinor: amount('price', 'Price'),
    wholesalePriceMinor: amount('wholesale_price', 'Wholesale price'),
    costMinor: amount('cost', 'Cost'),
    tracksStock: bool('tracks_stock', 'Tracks stock'),
    tracksBatches: bool('tracks_batches', 'Tracks batches'),
    reorderLevel: whole('reorder_level', 'Reorder level'),
    expiryWarningDays: whole('expiry_warning_days', 'Expiry warning days'),
    pack: packName && packFactor !== null && packFactor >= 2 ? { name: packName, factor: packFactor, priceMinor: amount('pack_price', 'Pack price'), barcode: text('pack_barcode') } : null,
  };
  return { value: errors.length ? null : value, errors };
}
