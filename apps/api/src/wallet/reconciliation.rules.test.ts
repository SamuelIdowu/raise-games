import { describe, expect, it } from 'vitest';
import { walletAgrees } from './reconciliation.rules';

describe('provider wallet check', () => {
  it('agrees when the wallet equals the books, or is short by no more than what is in flight', () => {
    expect(walletAgrees(10_000, 10_000, 0)).toBe(true);
    expect(walletAgrees(7_000, 10_000, 3_100)).toBe(true); // a ₦30 transfer + fee in flight
    expect(walletAgrees(6_800, 10_000, 3_100)).toBe(false); // short beyond in-flight
    expect(walletAgrees(9_999, 10_000, 0)).toBe(false);
  });

  it('never agrees when the wallet holds more than the books', () => {
    expect(walletAgrees(10_001, 10_000, 5_000)).toBe(false);
  });
});
