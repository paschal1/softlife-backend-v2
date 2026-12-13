import { DEFAULT_RECEIPT, receiptSettings, requiredFields } from './policies';

describe('settings defaults', () => {
  it('fills every missing key with its default', () => {
    expect(receiptSettings({})).toEqual(DEFAULT_RECEIPT);
    expect(receiptSettings(null)).toEqual(DEFAULT_RECEIPT);
    expect(requiredFields({ customerOnEverySale: true }).customerOnEverySale).toBe(true);
    expect(requiredFields({ customerOnEverySale: true }).customerPhone).toBe(true);
  });

  it('ignores stored values of the wrong type and unknown keys', () => {
    const r = receiptSettings({ showLogo: 'yes', footer: 42, somethingElse: true });
    expect(r.showLogo).toBe(true);
    expect(r.footer).toBe(DEFAULT_RECEIPT.footer);
    expect(r).not.toHaveProperty('somethingElse');
  });
});
