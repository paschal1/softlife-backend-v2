/**
 * Receipt and required-field settings: stored as JSON on the organization, always read
 * through these functions so every key has a defined default, whatever is (or isn't) stored.
 */

export interface ReceiptSettings {
  showLogo: boolean;
  showBusinessName: boolean;
  showBranchAddress: boolean;
  showBranchPhone: boolean;
  showCashier: boolean;
  showCustomer: boolean;
  showOrderType: boolean;
  showTenderedAndChange: boolean;
  showTransferReference: boolean;
  /** Bank account for paying by transfer, on receipts that still have money due. */
  showBankAccount: boolean;
  /** Up to 3 lines, e.g. "Goods sold in good condition are not returnable". */
  footer: string;
}

export const DEFAULT_RECEIPT: ReceiptSettings = {
  showLogo: true,
  showBusinessName: true,
  showBranchAddress: true,
  showBranchPhone: true,
  showCashier: true,
  showCustomer: true,
  showOrderType: true,
  showTenderedAndChange: true,
  showTransferReference: true,
  showBankAccount: true,
  footer: 'Thank you for your patronage!',
};

export interface RequiredFields {
  customerPhone: boolean;
  customerAddress: boolean;
  customerEmail: boolean;
  /** Every sale must have a customer attached. */
  customerOnEverySale: boolean;
  /** A discount needs a note saying why. */
  noteOnDiscount: boolean;
}

export const DEFAULT_REQUIRED: RequiredFields = {
  customerPhone: true,
  customerAddress: false,
  customerEmail: false,
  customerOnEverySale: false,
  noteOnDiscount: true,
};

function merge<T extends object>(defaults: T, stored: unknown): T {
  const out = { ...defaults };
  if (stored && typeof stored === 'object') {
    for (const key of Object.keys(defaults) as (keyof T)[]) {
      const value = (stored as Record<string, unknown>)[key as string];
      if (value !== undefined && typeof value === typeof defaults[key]) out[key] = value as T[keyof T];
    }
  }
  return out;
}

export const receiptSettings = (stored: unknown): ReceiptSettings => merge(DEFAULT_RECEIPT, stored);
export const requiredFields = (stored: unknown): RequiredFields => merge(DEFAULT_REQUIRED, stored);
