import { describe, expect, it } from 'vitest';
import { formatBps, formatMinor, minorToInput, parseMajorToMinor } from './money';

describe('money helpers', () => {
  it('formats minor units with the naira sign, or the code for other currencies', () => {
    expect(formatMinor(150_000)).toBe('₦1,500.00');
    expect(formatMinor(5)).toBe('₦0.05');
    expect(formatMinor(-2_500)).toBe('−₦25.00');
    expect(formatMinor(1_000, 'XAB')).toBe('10.00 XAB');
  });

  it('parses typed amounts exactly, and refuses anything ambiguous', () => {
    expect(parseMajorToMinor('1,500.50')).toBe(150_050);
    expect(parseMajorToMinor('₦ 20')).toBe(2_000);
    expect(parseMajorToMinor('0.1')).toBe(10);
    expect(parseMajorToMinor('19.99')).toBe(1_999); // no float rounding
    expect(parseMajorToMinor('1.234')).toBeNull();
    expect(parseMajorToMinor('-5')).toBeNull();
    expect(parseMajorToMinor('abc')).toBeNull();
    expect(parseMajorToMinor('')).toBeNull();
  });

  it('round-trips through the input format, and shows basis points as a percentage', () => {
    expect(minorToInput(150_050)).toBe('1500.50');
    expect(parseMajorToMinor(minorToInput(7))).toBe(7);
    expect(formatBps(500)).toBe('5%');
    expect(formatBps(250)).toBe('2.5%');
    expect(formatBps(null)).toBe('Not set');
  });
});

describe('stake terms (Sprint 21)', () => {
  it('match the ledger: pot is both stakes, fee rounded down', async () => {
    const { stakeTerms, bandFor } = await import('./staking');
    expect(stakeTerms(1_000, 1_000)).toEqual({
      potMinor: 2_000,
      feeMinor: 200,
      winningsMinor: 1_800,
    });
    expect(stakeTerms(333, 1_000)).toEqual({ potMinor: 666, feeMinor: 66, winningsMinor: 600 });
    const bands = [{ label: 'Low', minMinor: 100, maxMinor: 5_000 }];
    expect(bandFor(5_000, bands)?.label).toBe('Low');
    expect(bandFor(5_001, bands)).toBeNull();
  });
});
