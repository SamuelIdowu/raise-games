import { and, eq, inArray, or } from 'drizzle-orm';
import { db, schema } from '../db/client';
import { ensureRedis, redis } from '../cache/redis';

/**
 * Who is online (tester feedback 2026-12-07).
 *
 * "Online" means the player has a live realtime connection. Each API instance writes
 * `presence:{userId}` for its connected sockets and refreshes it every minute, with a TTL,
 * so a crashed instance or a sleeping free-tier host cannot leave anyone "online" for long.
 * When a player's last socket closes, the key is removed and `users.last_seen_at` set.
 *
 * Privacy: a player who turns off "Show when I'm active" is never shown, and does not see
 * anyone else's activity either. Players with a block either way never see each other's.
 */
export type PresenceStatus = 'online' | 'recent' | 'away';

export interface Presence {
  status: PresenceStatus;
  /** Last time the player was connected; null while online or if never seen. */
  lastSeenAt: string | null;
}

/** How long an instance's mark lasts without a refresh. Refreshed every REFRESH_MS. */
export const PRESENCE_TTL_MS = 150_000;
export const PRESENCE_REFRESH_MS = 60_000;
/** Seen this recently counts as "active recently". */
export const RECENT_MS = 15 * 60_000;
/** Beyond this, the exact last-seen time is not shared ("a while ago"). */
export const LAST_SEEN_VISIBLE_MS = 7 * 24 * 60 * 60_000;

const key = (userId: string) => `presence:${userId}`;

let connecting: Promise<void> | null = null;

/**
 * The shared client connects lazily with no offline queue: wait until it can take commands.
 * One pending promise per connect attempt, so concurrent callers do not pile up listeners.
 */
async function ready(): Promise<void> {
  if (redis.status === 'ready') return;
  connecting ??= (async () => {
    await ensureRedis();
    if (redis.status === 'ready') return;
    await new Promise<void>((resolve, reject) => {
      const onReady = () => {
        redis.off('error', onError);
        resolve();
      };
      const onError = (error: Error) => {
        redis.off('ready', onReady);
        reject(error);
      };
      redis.once('ready', onReady);
      redis.once('error', onError);
    });
  })().finally(() => {
    connecting = null;
  });
  return connecting;
}

export async function markOnline(userIds: string[]): Promise<void> {
  if (userIds.length === 0) return;
  await ready();
  const pipe = redis.pipeline();
  const at = String(Date.now());
  for (const id of new Set(userIds)) pipe.set(key(id), at, 'PX', PRESENCE_TTL_MS);
  await pipe.exec();
}

export async function markOffline(userId: string, now: Date = new Date()): Promise<void> {
  await ready()
    .then(() => redis.del(key(userId)))
    .catch(() => undefined);
  await touchLastSeen(userId, now);
}

export async function touchLastSeen(userId: string, now: Date = new Date()): Promise<void> {
  await db.update(schema.users).set({ lastSeenAt: now }).where(eq(schema.users.id, userId));
}

/**
 * Connected players' last-seen, refreshed with their presence mark: if an instance dies
 * without disconnect events, "last seen" is then minutes old, not the connect time.
 */
export async function touchLastSeenMany(userIds: string[], now: Date = new Date()): Promise<void> {
  const ids = [...new Set(userIds)];
  if (ids.length === 0) return;
  await db.update(schema.users).set({ lastSeenAt: now }).where(inArray(schema.users.id, ids));
}

/** Pure: what to show for a player, given whether they are connected and when last seen. */
export function presenceOf(online: boolean, lastSeenAt: Date | null, now: Date): Presence {
  if (online) return { status: 'online', lastSeenAt: null };
  if (!lastSeenAt) return { status: 'away', lastSeenAt: null };
  const ago = now.getTime() - lastSeenAt.getTime();
  if (ago < RECENT_MS) return { status: 'recent', lastSeenAt: lastSeenAt.toISOString() };
  return {
    status: 'away',
    lastSeenAt: ago < LAST_SEEN_VISIBLE_MS ? lastSeenAt.toISOString() : null,
  };
}

/**
 * Presence of `userIds` as `viewerId` may see it: null where hidden (privacy setting or a
 * block either way). One DB read, one block read and one Redis MGET per call.
 */
export async function presenceFor(
  viewerId: string | null,
  userIds: string[],
  now: Date = new Date(),
): Promise<Map<string, Presence | null>> {
  const ids = [...new Set(userIds)];
  const out = new Map<string, Presence | null>(ids.map((id) => [id, null]));
  if (ids.length === 0) return out;

  const rows = await db
    .select({
      id: schema.users.id,
      lastSeenAt: schema.users.lastSeenAt,
      showActivity: schema.users.showActivity,
    })
    .from(schema.users)
    .where(inArray(schema.users.id, viewerId ? [...ids, viewerId] : ids));
  const byId = new Map(rows.map((r) => [r.id, r]));
  if (viewerId && byId.get(viewerId)?.showActivity === false) return out;

  const blocked = new Set<string>();
  if (viewerId) {
    const blocks = await db
      .select({ a: schema.userBlocks.blockerId, b: schema.userBlocks.blockedId })
      .from(schema.userBlocks)
      .where(
        or(
          and(eq(schema.userBlocks.blockerId, viewerId), inArray(schema.userBlocks.blockedId, ids)),
          and(eq(schema.userBlocks.blockedId, viewerId), inArray(schema.userBlocks.blockerId, ids)),
        ),
      );
    for (const r of blocks) blocked.add(r.a === viewerId ? r.b : r.a);
  }

  let online: Array<string | null> = ids.map(() => null);
  try {
    await ready();
    online = await redis.mget(ids.map(key));
  } catch {
    // Redis down: fall back to last-seen only.
  }

  ids.forEach((id, i) => {
    const row = byId.get(id);
    if (!row || !row.showActivity || blocked.has(id)) return;
    out.set(id, presenceOf(online[i] !== null, row.lastSeenAt, now));
  });
  return out;
}
