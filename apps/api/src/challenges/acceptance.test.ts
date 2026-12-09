import { describe, expect, it } from 'vitest';
import { acceptanceDeadlineFor, expiringNoticeLeadMs, MAX_ACCEPTANCE_MS } from './acceptance';

const now = new Date('2026-12-07T12:00:00Z');
const at = (ms: number) => new Date(now.getTime() + ms);
const H = 60 * 60 * 1000;

describe('acceptanceDeadlineFor', () => {
  it('defaults to the start time when it is less than a day away', () => {
    expect(acceptanceDeadlineFor(now, at(4 * H))).toEqual(at(4 * H));
  });

  it('caps "until start" at 24 hours', () => {
    expect(acceptanceDeadlineFor(now, at(72 * H), 'until_start')).toEqual(at(MAX_ACCEPTANCE_MS));
  });

  it('uses the chosen window when the start is later', () => {
    expect(acceptanceDeadlineFor(now, at(10 * H), '1h')).toEqual(at(H));
    expect(acceptanceDeadlineFor(now, at(10 * H), '30m')).toEqual(at(H / 2));
  });

  it('never runs past the start time', () => {
    expect(acceptanceDeadlineFor(now, at(2 * H), '12h')).toEqual(at(2 * H));
  });
});

describe('expiringNoticeLeadMs', () => {
  it('scales the warning with the window', () => {
    expect(expiringNoticeLeadMs(now, at(24 * H))).toBe(H);
    expect(expiringNoticeLeadMs(now, at(H))).toBe(15 * 60 * 1000);
    expect(expiringNoticeLeadMs(now, at(H / 2))).toBe(10 * 60 * 1000);
  });
});
