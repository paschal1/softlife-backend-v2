import { escapeHtml, ReceiptData, renderHtml, renderText } from './receipt-format';

const receipt: ReceiptData = {
  businessName: 'Aqua Pure Water',
  currency: 'NGN',
  branchName: 'Rumuola Outlet',
  branchAddress: '12 Rumuola Road, Port Harcourt',
  branchPhone: '+2348031234567',
  saleNumber: 1024,
  occurredAt: new Date('2026-09-28T14:05:00Z'),
  timezone: 'Africa/Lagos',
  cashierName: 'Tolu',
  registerName: 'Till 1',
  customerName: 'Mama Nkechi',
  orderType: 'walk_in',
  items: [
    { name: 'Pure Water (Bag of 20 sachets)', quantity: 10, unit: 'bag', unitPriceMinor: 30_000, discountMinor: 0, lineTotalMinor: 300_000 },
    { name: 'Bottled Water 75cl (Pack of 12)', quantity: 1, unit: 'pack', unitPriceMinor: 250_000, discountMinor: 50_000, lineTotalMinor: 200_000 },
  ],
  subtotalMinor: 550_000,
  discountMinor: 50_000,
  totalMinor: 500_000,
  payments: [{ method: 'cash', amountMinor: 500_000, tenderedMinor: 1_000_000, reference: null }],
  changeMinor: 500_000,
  creditMinor: 0,
  delivery: null,
  status: 'completed',
  voidReason: null,
};

describe('renderText', () => {
  it.each([32, 48] as const)('never exceeds %i columns', (width) => {
    for (const line of renderText(receipt, width).split('\n')) expect(line.length).toBeLessThanOrEqual(width);
  });

  it('shows the essentials and uses NGN (printers often lack ₦)', () => {
    const text = renderText(receipt);
    expect(text).toContain('Receipt #1024');
    expect(text).toContain('TOTAL (NGN)');
    expect(text).toContain('5,000.00');
    expect(text).toContain('Change');
    expect(text).not.toContain('₦');
  });

  it('uses the business currency, not naira, for other countries', () => {
    const text = renderText({ ...receipt, currency: 'GHS' });
    expect(text).toContain('TOTAL (GHS)');
    expect(renderHtml({ ...receipt, currency: 'GHS' })).toContain('GH₵5,000.00');
  });

  it('marks voided receipts', () => {
    expect(renderText({ ...receipt, status: 'voided', voidReason: 'Wrong item' })).toContain('*** VOID ***');
  });
});

describe('renderHtml', () => {
  it('escapes names so a customer called <script> cannot inject into the page', () => {
    const html = renderHtml({ ...receipt, customerName: '<script>alert(1)</script>' });
    expect(html).not.toContain('<script>alert');
    expect(html).toContain('&lt;script&gt;');
  });

  it('escapes all five special characters', () => {
    expect(escapeHtml(`&<>"'`)).toBe('&amp;&lt;&gt;&quot;&#39;');
  });
});
