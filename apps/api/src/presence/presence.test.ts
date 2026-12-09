import { describe, expect, it } from 'vitest';
import { presenceOf, RECENT_MS, LAST_SEEN_VISIBLE_MS } from './presence';

const now = new Date('2026-12-07T12:00:00Z');
const ago = (ms: number) => new Date(now.getTime() - ms);

describe('presenceOf', () => {
  it('is online while connected, without a last-seen time', () => {
    expect(presenceOf(true, ago(60_000), now)).toEqual({ status: 'online', lastSeenAt: null });
  });

  it('is "recent" within 15 minutes of the last connection', () => {
    expect(presenceOf(false, ago(RECENT_MS - 1000), now).status).toBe('recent');
  });

  it('is away after that, with the time shared for a week only', () => {
    const lastWeek = presenceOf(false, ago(2 * 60 * 60_000), now);
    expect(lastWeek).toEqual({ status: 'away', lastSeenAt: ago(2 * 60 * 60_000).toISOString() });
    expect(presenceOf(false, ago(LAST_SEEN_VISIBLE_MS + 1000), now)).toEqual({
      status: 'away',
      lastSeenAt: null,
    });
  });

  it('is away with no time for a player never seen', () => {
    expect(presenceOf(false, null, now)).toEqual({ status: 'away', lastSeenAt: null });
  });
});
