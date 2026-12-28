import { describe, expect, it } from 'vitest';
import { ROOM_COPY, postingNotice } from './rooms.rules';

describe('postingNotice', () => {
  const now = new Date('2026-12-26T12:00:00Z');
  const ok = { closed: false, silencedUntil: null, suspended: false };

  it('lets a member in good standing post', () => {
    expect(postingNotice(ok, now)).toBeNull();
  });

  it('explains each reason, account standing first', () => {
    expect(postingNotice({ ...ok, closed: true }, now)).toBe(ROOM_COPY.closed);
    expect(postingNotice({ ...ok, closed: true, suspended: true }, now)).toBe(ROOM_COPY.suspended);
  });

  it('ends a pause at its time', () => {
    const at = (ms: number) => new Date(now.getTime() + ms);
    expect(postingNotice({ ...ok, silencedUntil: at(1) }, now)).toBe(ROOM_COPY.silenced);
    expect(postingNotice({ ...ok, silencedUntil: at(0) }, now)).toBeNull();
  });
});
