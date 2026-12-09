import { describe, expect, it } from 'vitest';
import { closesAt, MAX_OPEN_MS, windowsFor } from './acceptance';

const H = 3_600_000;
const now = 1_800_000_000_000;

describe('closesAt', () => {
  it('closes at the start by default, at most 24 hours out', () => {
    expect(closesAt(now, now + 3 * H, 'until_start')).toBe(now + 3 * H);
    expect(closesAt(now, now + 72 * H, 'until_start')).toBe(now + MAX_OPEN_MS);
  });

  it('never runs past the start', () => {
    expect(closesAt(now, now + 2 * H, '12h')).toBe(now + 2 * H);
    expect(closesAt(now, now + 5 * H, '1h')).toBe(now + H);
  });
});

describe('windowsFor', () => {
  it('only offers windows shorter than the time to the start', () => {
    expect(windowsFor(now, now + 2 * H).map((o) => o.value)).toEqual(['until_start', '30m', '1h']);
  });
});
