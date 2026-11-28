import { describe, expect, it } from 'vitest';
import { canonicalPair, ratingGapBetween, stakedGapDecision } from './pairing';

describe('pairing fairness helpers', () => {
  it('orders a pair canonically regardless of call order', () => {
    const a = canonicalPair('user-a', 'user-b');
    const b = canonicalPair('user-b', 'user-a');
    expect(a).toEqual({ userAId: 'user-a', userBId: 'user-b' });
    expect(b).toEqual(a);
  });

  it('computes an absolute rating gap', () => {
    expect(ratingGapBetween(1250, 1000)).toBe(250);
    expect(ratingGapBetween(1000, 1250)).toBe(250);
    expect(ratingGapBetween(1000, 1000)).toBe(0);
  });
});

describe('staked rating gap (ADR 0003 §4)', () => {
  it('warns from 200, blocks from 400, and never touches free play', () => {
    expect(stakedGapDecision(199, 1_000)).toBe('ok');
    expect(stakedGapDecision(200, 1_000)).toBe('confirm');
    expect(stakedGapDecision(399, 1_000)).toBe('confirm');
    expect(stakedGapDecision(400, 1_000)).toBe('blocked');
    expect(stakedGapDecision(900, 0)).toBe('ok');
  });
});
