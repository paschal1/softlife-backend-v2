import { countCorrection, expectedWhenCounted, purchaseOrderStatusAfterReceipt } from './counting';

describe('countCorrection', () => {
  it('a count that matches posts nothing, even with sales after it', () => {
    // 100 on the shelf when counted; 15 sold since: system shows 85 now.
    expect(countCorrection(100, 85, -15)).toBe(0);
    expect(expectedWhenCounted(85, -15)).toBe(100);
  });

  it('a shortfall found during busy trading is exactly the shortfall', () => {
    expect(countCorrection(96, 85, -15)).toBe(-4);
  });

  it('a delivery after the count does not distort it', () => {
    expect(countCorrection(50, 250, 200)).toBe(0);
  });
});

describe('purchaseOrderStatusAfterReceipt', () => {
  it('moves through partly received to received', () => {
    expect(purchaseOrderStatusAfterReceipt([{ quantity: 10, received: 0 }])).toBe('sent');
    expect(purchaseOrderStatusAfterReceipt([{ quantity: 10, received: 4 }, { quantity: 5, received: 0 }])).toBe('partially_received');
    expect(purchaseOrderStatusAfterReceipt([{ quantity: 10, received: 10 }, { quantity: 5, received: 6 }])).toBe('received');
  });
});
