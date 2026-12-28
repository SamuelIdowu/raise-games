/** Community rooms (tester feedback 2026-12-26): one public, moderated room per game. */
export const ROOMS_FLAG_KEY = 'community.rooms';

/**
 * Per-player limits in one room, on top of the per-player chat limits. Tighter than a DM:
 * every message reaches the whole room.
 */
export const ROOM_LIMITS = [
  { name: 'burst', max: 4, windowMs: 10_000 },
  { name: 'hour', max: 120, windowMs: 3_600_000 },
] as const;

export const ROOM_COPY = {
  notFound: 'Room not found',
  closed: 'This room is closed for now.',
  silenced: 'A moderator has paused your messages in this room.',
  suspended: 'Messaging is paused on your account while a suspension is active.',
  tooFast: 'You are sending messages too fast',
  removed: 'Removed by a moderator',
} as const;

export interface PostFacts {
  closed: boolean;
  silencedUntil: Date | null;
  suspended: boolean;
}

/** Why a member cannot post right now, or null when they can. */
export function postingNotice(f: PostFacts, now: Date): string | null {
  if (f.suspended) return ROOM_COPY.suspended;
  if (f.closed) return ROOM_COPY.closed;
  if (f.silencedUntil && f.silencedUntil > now) return ROOM_COPY.silenced;
  return null;
}
