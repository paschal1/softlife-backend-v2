import { DEFAULT_RECEIPT } from '../settings/policies';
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
  settings: DEFAULT_RECEIPT,
  logoDataUri: null,
  bankAccount: null,
  taxes: [],
  creditDueDate: null,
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

  it('follows the owner\'s receipt settings', () => {
    const lean = renderText({ ...receipt, settings: { ...DEFAULT_RECEIPT, showCashier: false, showCustomer: false, showTenderedAndChange: false, footer: 'No refunds\nThank you' } });
    expect(lean).not.toContain('Served by');
    expect(lean).not.toContain('Mama Nkechi');
    expect(lean).not.toContain('Change');
    expect(lean).toContain('No refunds');
  });

  it('shows where to pay by transfer only when money is still due', () => {
    const bankAccount = { bankName: 'Access Bank', accountName: 'Aqua Pure Ltd', accountNumber: '0123456789' };
    expect(renderText({ ...receipt, bankAccount })).not.toContain('0123456789');
    expect(renderText({ ...receipt, bankAccount, creditMinor: 100_000 })).toContain('0123456789');
  });

  it('shows taxes: added ones before the total, included ones after', () => {
    const text = renderText({ ...receipt, taxes: [{ label: 'VAT 7.5%', amountMinor: 37_500, inclusive: false }, { label: 'Levy 1%', amountMinor: 5_000, inclusive: true }] });
    const lines = text.split('\n');
    const vat = lines.findIndex((l) => l.startsWith('VAT 7.5%'));
    const total = lines.findIndex((l) => l.startsWith('TOTAL'));
    const levy = lines.findIndex((l) => l.includes('Includes Levy 1%'));
    expect(vat).toBeGreaterThan(-1);
    expect(vat).toBeLessThan(total);
    expect(levy).toBeGreaterThan(total);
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
