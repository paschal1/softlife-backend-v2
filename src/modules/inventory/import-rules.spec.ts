import { parseAmount, parseBool, parseDate, parseItemType, readItemRow } from './import-rules';

describe('import cell readers', () => {
  it('money as people type it', () => {
    expect(parseAmount('₦4,200.50', 2)).toBe(420_050);
    expect(parseAmount('4200', 2)).toBe(420_000);
    expect(parseAmount('3500', 0)).toBe(3_500);
    expect(parseAmount('', 2)).toBeNull();
    expect(parseAmount('four', 2)).toBe('invalid');
  });

  it('yes/no', () => {
    expect(parseBool('Yes')).toBe(true);
    expect(parseBool('0')).toBe(false);
    expect(parseBool('maybe')).toBe('invalid');
  });

  it('dates: ISO or DD/MM/YYYY, and only real ones', () => {
    expect(parseDate('2027-01-31')).toBe('2027-01-31');
    expect(parseDate('31/01/2027')).toBe('2027-01-31');
    expect(parseDate('31/02/2027')).toBe('invalid');
    expect(parseDate('01-31-2027')).toBe('invalid');
  });

  it('item types in plain words', () => {
    expect(parseItemType('Raw material')).toBe('raw_material');
    expect(parseItemType('finished product')).toBe('finished');
    expect(parseItemType('drug')).toBe('invalid');
  });
});

describe('readItemRow', () => {
  it('reads a pharmacy row with a pack size', () => {
    const r = readItemRow(
      { name: 'Paracetamol 500mg', type: 'resale', unit: 'tablet', price: '50', tracks_batches: 'yes', pack_name: 'pack', pack_size: '100', pack_price: '4,200' },
      2,
    );
    expect(r.errors).toEqual([]);
    expect(r.value).toMatchObject({ priceMinor: 5_000, tracksBatches: true, pack: { name: 'pack', factor: 100, priceMinor: 420_000 } });
  });

  it('collects every problem in plain words', () => {
    const r = readItemRow({ name: '', type: 'drug', price: 'abc', pack_name: 'carton', pack_size: '1' }, 2);
    expect(r.value).toBeNull();
    expect(r.errors).toEqual([
      'Name is required',
      'Type must be raw material, intermediate, finished, resale, returnable or service',
      'Pack size must be 2 or more (how many base units in one pack)',
      'Price must be a number',
    ]);
  });
});
