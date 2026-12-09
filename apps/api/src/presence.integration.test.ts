/**
 * Online / last-seen status (tester feedback 2026-12-07): Redis marks who is connected,
 * last_seen_at covers the rest, and privacy and blocks hide it.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { v7 as uuidv7 } from 'uuid';
import { inArray, or } from 'drizzle-orm';
import { db, schema } from './db/client';
import { redis } from './cache/redis';
import { markOffline, markOnline, presenceFor, touchLastSeen } from './presence/presence';
import { RealtimeGateway } from './realtime/realtime.gateway';

describe('presence', () => {
  const userIds: string[] = [];
  let phone = Math.floor(Math.random() * 1_000_000);

  async function player(opts: { showActivity?: boolean; lastSeenAt?: Date } = {}) {
    const id = uuidv7();
    await db.insert(schema.users).values({
      id,
      phone: `+23496${(phone++).toString().padStart(8, '0')}`,
      displayName: `pr${id.slice(-4)}`,
      showActivity: opts.showActivity ?? true,
      lastSeenAt: opts.lastSeenAt ?? null,
    });
    userIds.push(id);
    return id;
  }

  afterAll(async () => {
    if (userIds.length) {
      await redis.del(...userIds.map((id) => `presence:${id}`));
      await db
        .delete(schema.userBlocks)
        .where(
          or(
            inArray(schema.userBlocks.blockerId, userIds),
            inArray(schema.userBlocks.blockedId, userIds),
          ),
        );
      await db.delete(schema.users).where(inArray(schema.users.id, userIds));
    }
  });

  it('shows online while connected, then last seen after the last socket closes', async () => {
    const viewer = await player();
    const p = await player();
    await markOnline([p]);
    expect((await presenceFor(viewer, [p])).get(p)).toEqual({ status: 'online', lastSeenAt: null });
    await markOffline(p);
    expect((await presenceFor(viewer, [p])).get(p)?.status).toBe('recent');
  });

  it('shows "away" with a last-seen time for older activity', async () => {
    const viewer = await player();
    const seen = new Date(Date.now() - 3 * 3600_000);
    const p = await player({ lastSeenAt: seen });
    expect((await presenceFor(viewer, [p])).get(p)).toEqual({
      status: 'away',
      lastSeenAt: seen.toISOString(),
    });
  });

  it('hides players who turned activity off, and hides everyone from them', async () => {
    const viewer = await player();
    const hidden = await player({ showActivity: false });
    await markOnline([viewer, hidden]);
    expect((await presenceFor(viewer, [hidden])).get(hidden)).toBeNull();
    expect((await presenceFor(hidden, [viewer])).get(viewer)).toBeNull();
  });

  it('hides presence across a block, either way', async () => {
    const viewer = await player();
    const blocked = await player();
    const blocker = await player();
    await markOnline([blocked, blocker]);
    await db.insert(schema.userBlocks).values([
      { blockerId: viewer, blockedId: blocked },
      { blockerId: blocker, blockedId: viewer },
    ]);
    const seen = await presenceFor(viewer, [blocked, blocker]);
    expect(seen.get(blocked)).toBeNull();
    expect(seen.get(blocker)).toBeNull();
  });

  it('stays online while another tab is open, and goes offline when the last one closes', async () => {
    const viewer = await player();
    const p = await player();
    await markOnline([p]);
    // The gateway asks the adapter which of the player's sockets are still open.
    const stillOpen: unknown[] = [{ id: 'second-tab' }];
    const gateway = Object.create(RealtimeGateway.prototype) as RealtimeGateway;
    Object.assign(gateway, {
      server: { in: () => ({ fetchSockets: async () => stillOpen }) },
      logger: { warn: () => undefined },
    });
    const closed = { data: { user: { sub: p } } } as unknown as Parameters<
      RealtimeGateway['handleDisconnect']
    >[0];

    await gateway.handleDisconnect(closed);
    expect((await presenceFor(viewer, [p])).get(p)?.status).toBe('online');

    stillOpen.length = 0;
    await gateway.handleDisconnect(closed);
    expect((await presenceFor(viewer, [p])).get(p)?.status).toBe('recent');
  });

  it('drops to "recent" when the mark lapses without a disconnect (a crashed instance)', async () => {
    const viewer = await player();
    const p = await player();
    await touchLastSeen(p);
    // What markOnline writes, with a TTL short enough to lapse during the test.
    await redis.set(`presence:${p}`, String(Date.now()), 'PX', 50);
    expect((await presenceFor(viewer, [p])).get(p)?.status).toBe('online');
    await new Promise((r) => setTimeout(r, 120));
    expect((await presenceFor(viewer, [p])).get(p)?.status).toBe('recent');
  });
});
