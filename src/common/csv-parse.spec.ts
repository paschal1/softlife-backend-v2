import { csvRecords, parseCsv } from './csv-parse';

describe('parseCsv', () => {
  it('handles quotes, commas, doubled quotes and line breaks inside cells', () => {
    expect(parseCsv('a,"b, c","say ""hi""","two\nlines"\r\n1,2,3,4')).toEqual([
      ['a', 'b, c', 'say "hi"', 'two\nlines'],
      ['1', '2', '3', '4'],
    ]);
  });

  it("strips Excel's byte-order mark and skips blank lines", () => {
    expect(parseCsv('\uFEFFname\n\nPanadol\n')).toEqual([['name'], ['Panadol']]);
  });
});

describe('csvRecords', () => {
  it('normalises headers', () => {
    expect(csvRecords('Name,Unit Cost (₦),Expiry Date\nPanadol,"1,200.50",2027-01-31').records).toEqual([
      { name: 'Panadol', unit_cost: '1,200.50', expiry_date: '2027-01-31' },
    ]);
  });
});
