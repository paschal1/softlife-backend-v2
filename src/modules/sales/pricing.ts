import { formatMoney } from '../../common/money';
import type { OrderType, SalePaymentMethod } from '../../database/database.types';

/**
 * Pure sale arithmetic: no database, no framework. Every number the customer pays is decided
 * here, so it is unit-tested exhaustively. All amounts are integer minor units of the business's currency.
 */

export interface PricedProduct {
  id: string;
  name: string;
  unit: string;
  sellingPriceMinor: number;
  wholesalePriceMinor: number | null;
}

export interface LineInput {
  productId: string;
  /** Catalogue entry to price from when selling a pack size ("product:unit"); defaults to productId. */
  unitKey?: string;
  quantity: number;
  discountMinor?: number;
  /**
   * Offline sync only: the price the till actually charged from its cached catalogue.
   * The sale already happened at this price, so it is honoured (and flagged if it differs).
   */
  unitPriceMinor?: number;
}

export interface PricedLine {
  lineNo: number;
  productId: string;
  productName: string;
  unit: string;
  quantity: number;
  unitPriceMinor: number;
  /** The catalogue price at the time the server priced it. Differs from unitPriceMinor only for offline sales. */
  catalogPriceMinor: number;
  discountMinor: number;
  lineTotalMinor: number;
}

export interface PricedSale {
  lines: PricedLine[];
  subtotalMinor: number;
  discountMinor: number;
  totalMinor: number;
}

export class PricingError extends Error {}

const show = (minor: number, currency?: string) => (currency ? formatMoney(minor, currency) : `${minor} (minor units)`);


/** Wholesale orders use the wholesale price where one is set (CUST-02); everything else uses retail. */
export function unitPriceFor(product: PricedProduct, orderType: OrderType): number {
  return orderType === 'wholesale' && product.wholesalePriceMinor !== null ? product.wholesalePriceMinor : product.sellingPriceMinor;
}

export function priceSale(lines: LineInput[], products: Map<string, PricedProduct>, orderType: OrderType): PricedSale {
  if (lines.length === 0) throw new PricingError('A sale needs at least one item');

  const priced = lines.map((line, i): PricedLine => {
    const product = products.get(line.unitKey ?? line.productId);
    if (!product) throw new PricingError(`Product ${line.productId} not found${line.unitKey ? ' in that pack size' : ''}`);
    if (!Number.isInteger(line.quantity) || line.quantity <= 0) throw new PricingError(`Quantity for ${product.name} must be a whole number above zero`);

    const catalogPriceMinor = unitPriceFor(product, orderType);
    const unitPriceMinor = line.unitPriceMinor ?? catalogPriceMinor;
    if (!Number.isInteger(unitPriceMinor) || unitPriceMinor < 0) throw new PricingError(`Price for ${product.name} must be a whole number of minor units, zero or more`);
    const gross = unitPriceMinor * line.quantity;
    const discountMinor = line.discountMinor ?? 0;
    if (!Number.isInteger(discountMinor) || discountMinor < 0) throw new PricingError('Discounts must be whole numbers of minor units, zero or more');
    if (discountMinor > gross) throw new PricingError(`Discount on ${product.name} is more than the line is worth`);

    return {
      lineNo: i + 1,
      productId: product.id,
      productName: product.name,
      unit: product.unit,
      quantity: line.quantity,
      unitPriceMinor,
      catalogPriceMinor,
      discountMinor,
      lineTotalMinor: gross - discountMinor,
    };
  });

  const subtotalMinor = priced.reduce((s, l) => s + l.unitPriceMinor * l.quantity, 0);
  const discountMinor = priced.reduce((s, l) => s + l.discountMinor, 0);
  return { lines: priced, subtotalMinor, discountMinor, totalMinor: subtotalMinor - discountMinor };
}

export interface PaymentInput {
  method: SalePaymentMethod;
  amountMinor: number;
  /** Cash handed over. Change = tendered − amount. */
  tenderedMinor?: number;
  reference?: string;
}

export interface PaymentPlan {
  paidMinor: number; // paid now: everything except credit and pay-on-delivery
  creditMinor: number;
  codMinor: number;
  cashMinor: number;
  walletMinor: number;
  changeMinor: number;
}

/** POS-03: the payments must add up to the total exactly. */
/** currency (e.g. 'NGN') only makes error messages readable; the arithmetic is currency-free. */
export function planPayments(totalMinor: number, payments: PaymentInput[], currency?: string): PaymentPlan {
  if (payments.length === 0 && totalMinor > 0) throw new PricingError('Add at least one payment');

  const methodsSeen = new Set<SalePaymentMethod>();
  let cashMinor = 0;
  let walletMinor = 0;
  let creditMinor = 0;
  let codMinor = 0;
  let otherMinor = 0;
  let changeMinor = 0;

  for (const p of payments) {
    if (!Number.isInteger(p.amountMinor) || p.amountMinor <= 0) throw new PricingError('Each payment must be a whole number of minor units above zero');
    // One line per method keeps receipts and reconciliation unambiguous. Two transfers? Add them up.
    if (p.method !== 'transfer' && p.method !== 'card' && methodsSeen.has(p.method)) {
      throw new PricingError(`Combine the ${p.method} payments into one`);
    }
    methodsSeen.add(p.method);

    if (p.tenderedMinor !== undefined) {
      if (p.method !== 'cash') throw new PricingError('Only cash payments take a tendered amount');
      if (p.tenderedMinor < p.amountMinor) throw new PricingError('Cash tendered is less than the cash amount');
      changeMinor += p.tenderedMinor - p.amountMinor;
    }
    if (p.method === 'transfer' && !p.reference?.trim()) throw new PricingError('A transfer payment needs its reference');

    if (p.method === 'cash') cashMinor += p.amountMinor;
    else if (p.method === 'wallet') walletMinor += p.amountMinor;
    else if (p.method === 'credit') creditMinor += p.amountMinor;
    else if (p.method === 'pay_on_delivery') codMinor += p.amountMinor;
    else otherMinor += p.amountMinor;
  }

  const sum = cashMinor + walletMinor + creditMinor + codMinor + otherMinor;
  if (sum !== totalMinor) {
    throw new PricingError(
      sum < totalMinor
        ? `Payments are ${show(totalMinor - sum, currency)} short of the ${show(totalMinor, currency)} total`
        : `Payments are ${show(sum - totalMinor, currency)} more than the ${show(totalMinor, currency)} total. For cash change, use tenderedMinor.`,
    );
  }

  return { paidMinor: sum - creditMinor - codMinor, creditMinor, codMinor, cashMinor, walletMinor, changeMinor };
}

export type CreditDecision =
  | { outcome: 'ok' }
  | { outcome: 'needs_approval'; limitMinor: number; projectedMinor: number }
  | { outcome: 'blocked'; limitMinor: number; projectedMinor: number };

/**
 * DEBT-02. A null limit means unlimited. Going over is either blocked (hard) or allowed
 * with a manager's PIN (soft, the default per Decision Q4).
 */
export function decideCredit(
  outstandingMinor: number,
  newCreditMinor: number,
  limitMinor: number | null,
  mode: 'soft' | 'hard',
): CreditDecision {
  if (newCreditMinor === 0 || limitMinor === null) return { outcome: 'ok' };
  const projectedMinor = outstandingMinor + newCreditMinor;
  if (projectedMinor <= limitMinor) return { outcome: 'ok' };
  return mode === 'hard'
    ? { outcome: 'blocked', limitMinor, projectedMinor }
    : { outcome: 'needs_approval', limitMinor, projectedMinor };
}
