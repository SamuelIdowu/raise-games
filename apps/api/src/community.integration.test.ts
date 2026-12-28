/**
 * Community rooms: flag gate, membership by game profile, live-safe blocking, limits,
 * reports, moderator actions and retention. Needs Postgres and Redis. Uses its own game, so
 * it never touches a real room.
 */
process.env.NOTIFICATIONS_JOBS_DISABLED = 'true';
process.env.OUTBOX_RELAY_DISABLED = 'true';
process.env.CHAT_JOBS_DISABLED = 'true';
process.env.LEDGER_JOBS_DISABLED = 'true';
process.env.TOURNAMENT_JOBS_DISABLED = 'true';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Test, TestingModule } from '@nestjs/testing';
import { v7 as uuidv7 } from 'uuid';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';

import { AppModule } from './app.module';
import type { AuthedUser } from './auth/jwt-auth.guard';
import { ensureRedis } from './cache/redis';
import { ChatService } from './chat/chat.service';
import { RoomsEnabledGuard } from './community/rooms.controller';
import { ROOM_COPY, ROOM_LIMITS, ROOMS_FLAG_KEY } from './community/rooms.rules';
import { RoomsService } from './community/rooms.service';
import { db, schema } from './db/client';
import { AdminService } from './moderation/admin.service';
import { RealtimePublisher } from './realtime/realtime.publisher';
import { RetentionService } from './retention/retention.service';
import { retryOnDeadlock } from './test-fixtures/retry';

describe('community rooms', () => {
  let moduleRef: TestingModule;
  let rooms: RoomsService;
  let flagBefore = false;
  let roomId = '';
  const gameId = uuidv7();
  const userIds: string[] = [];
  let phone = Math.floor(Math.random() * 1_000_000);

  async function person(
    name: string,
    opts: { plays?: boolean; role?: AuthedUser['role'] } = {},
  ): Promise<AuthedUser> {
    const id = uuidv7();
    const role = opts.role ?? 'player';
    await db.insert(schema.users).values({
      id,
      phone: `+23484${(phone++).toString().padStart(8, '0')}`,
      displayName: `${name}_${id.slice(-6)}`,
      role,
    });
    userIds.push(id);
    if (opts.plays !== false)
      await db
        .insert(schema.gameProfiles)
        .values({ id: uuidv7(), userId: id, gameId, inGameId: `${name}_${id.slice(-6)}` });
    return { sub: id, sid: uuidv7(), role };
  }

  async function setFlag(enabled: boolean): Promise<boolean> {
    const f = schema.featureFlags;
    const where = and(eq(f.key, ROOMS_FLAG_KEY), eq(f.stage, '1'), isNull(f.jurisdiction));
    const [row] = await db.select({ enabled: f.enabled }).from(f).where(where);
    await db.update(f).set({ enabled }).where(where);
    return row!.enabled;
  }

  const status = (p: Promise<unknown>) =>
    p.then(
      () => 200,
      (e: { getStatus?: () => number }) => e.getStatus?.() ?? 500,
    );
  const say = (u: AuthedUser, body: string, now?: Date) =>
    rooms.send(u, roomId, { body, clientMsgId: uuidv7() }, now);
  const bodies = async (u: AuthedUser) =>
    (await rooms.messages(u, roomId, {})).messages.map((m) => m.body);

  beforeAll(async () => {
    await ensureRedis();
    moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    await moduleRef.init();
    rooms = moduleRef.get(RoomsService);
    await db.insert(schema.games).values({
      id: gameId,
      key: `room_test_${gameId.slice(-8)}`,
      name: 'Room Test',
      idFields: [],
    });
    flagBefore = await setFlag(true);
    const { items } = await rooms.list(await person('first'));
    expect(items).toHaveLength(1);
    roomId = items[0]!.conversationId;
  }, 60_000);

  afterAll(async () => {
    await retryOnDeadlock(async () => {
      await setFlag(flagBefore);
      await db.transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL raise.allow_purge = 'on'`);
        await tx.delete(schema.conversations).where(eq(schema.conversations.gameId, gameId));
        await tx.delete(schema.auditLog).where(inArray(schema.auditLog.actorId, userIds));
        await tx.delete(schema.sanctions).where(inArray(schema.sanctions.userId, userIds));
        await tx.delete(schema.userBlocks).where(inArray(schema.userBlocks.blockerId, userIds));
        await tx.delete(schema.gameProfiles).where(eq(schema.gameProfiles.gameId, gameId));
        await tx.delete(schema.users).where(inArray(schema.users.id, userIds));
        await tx.delete(schema.games).where(eq(schema.games.id, gameId));
      });
    });
    await moduleRef.close();
  }, 60_000);

  it('answers 404 everywhere while the flag is off, sockets included', async () => {
    const a = await person('flag');
    await setFlag(false);
    try {
      expect(await status(new RoomsEnabledGuard().canActivate())).toBe(404);
      expect(await status(rooms.assertCanWatch(a, roomId))).toBe(404);
    } finally {
      await setFlag(true);
    }
    expect(await status(rooms.assertCanWatch(a, roomId))).toBe(200);
  });

  it('opens one room per game, only to its players and staff', async () => {
    const a = await person('ada');
    const outsider = await person('nosy', { plays: false });
    const mod = await person('mod', { plays: false, role: 'moderator' });
    const [mine, again] = await Promise.all([rooms.list(a), rooms.list(a)]);
    expect(mine.items.map((r) => r.conversationId)).toEqual([roomId]);
    expect(again.items.map((r) => r.conversationId)).toEqual([roomId]);

    expect((await rooms.list(outsider)).items).toEqual([]);
    expect(await status(rooms.get(outsider, roomId))).toBe(404);
    expect(await status(rooms.messages(outsider, roomId, {}))).toBe(404);
    expect(await status(say(outsider, 'hi'))).toBe(404);
    expect(await status(rooms.assertCanWatch(outsider, roomId))).toBe(404);
    expect((await rooms.get(mod, roomId)).canModerate).toBe(true);
  });

  it('delivers to the room, dedupes a retry and tracks unread', async () => {
    const a = await person('sender');
    const b = await person('reader');
    await rooms.markRead(b, roomId);
    const emit = vi.spyOn(moduleRef.get(RealtimePublisher), 'emit');
    const input = { body: 'anyone up for a game?', clientMsgId: uuidv7() };
    const first = await rooms.send(a, roomId, input);
    const retry = await rooms.send(a, roomId, input);
    expect(retry).toMatchObject({ deduped: true, message: { id: first.message.id } });
    expect(emit.mock.calls.filter((c) => c[1] === 'room:message')).toEqual([
      [`room:${roomId}`, 'room:message', first.message],
    ]);
    emit.mockRestore();

    const unread = async (u: AuthedUser) => (await rooms.list(u)).items[0]!.unread;
    expect(await unread(b)).toBe(true);
    expect(await unread(a)).toBe(false);
    await rooms.markRead(b, roomId);
    expect(await unread(b)).toBe(false);
    // Nobody is notified: a busy room would flood every member.
    const events = await db
      .select()
      .from(schema.outboxEvents)
      .where(eq(schema.outboxEvents.subjectId, first.message.id));
    expect(events).toEqual([]);
  });

  it('hides players you blocked, without telling them', async () => {
    const a = await person('blocker');
    const b = await person('blocked');
    await say(b, 'before the block');
    await moduleRef.get(ChatService).block(a, b.sub);
    await say(b, 'after the block');
    expect(await bodies(a)).not.toContain('before the block');
    expect(await bodies(a)).not.toContain('after the block');
    expect((await rooms.get(a, roomId)).hiddenUserIds).toEqual([b.sub]);
    expect((await rooms.get(b, roomId)).hiddenUserIds).toEqual([]);
    expect(await bodies(b)).toContain('after the block');
  });

  it('limits bursts and pages back through history', async () => {
    const a = await person('fast');
    const max = ROOM_LIMITS[0].max;
    for (let i = 0; i < max; i++) await say(a, `burst ${i}`);
    expect(await status(say(a, 'one too many'))).toBe(429);

    const page = await rooms.messages(a, roomId, { limit: 2 });
    expect(page.messages.map((m) => m.body)).toEqual([`burst ${max - 2}`, `burst ${max - 1}`]);
    const older = await rooms.messages(a, roomId, { limit: 2, before: page.nextCursor! });
    expect(older.messages.map((m) => m.body)).toEqual([`burst ${max - 4}`, `burst ${max - 3}`]);
  });

  it('puts reports in the moderator queue with the conversation around them', async () => {
    const a = await person('reporter');
    const b = await person('rude');
    const { message } = await say(b, 'you are all terrible');
    const input = { reason: 'harassment' as const };
    expect((await rooms.report(a, roomId, message.id, input)).alreadyReported).toBe(false);
    expect((await rooms.report(a, roomId, message.id, input)).alreadyReported).toBe(true);
    const [row] = await db
      .select()
      .from(schema.messageReports)
      .where(eq(schema.messageReports.messageId, message.id));
    // Oldest first with a page limit, so look the row up through a wide page.
    const queue = await moduleRef.get(AdminService).reportsQueue({ status: 'open', limit: 10_000 });
    expect(queue.items.find((i) => i.id === row!.id)).toMatchObject({
      kind: 'message',
      scope: 'room',
      conversation_id: roomId,
      subject_user_id: b.sub,
      body_snapshot: 'you are all terrible',
    });
  });

  it('lets staff remove a message, pause a player and close the room, all audited', async () => {
    const a = await person('member');
    const mod = await person('mod2', { plays: false, role: 'moderator' });
    const { message } = await say(a, 'buy cheap coins here');

    await rooms.removeMessage(mod, roomId, message.id);
    const seen = (await rooms.messages(a, roomId, {})).messages.find((m) => m.id === message.id);
    expect(seen).toMatchObject({ removed: true, body: ROOM_COPY.removed });
    const [kept] = await db
      .select({ body: schema.messages.body })
      .from(schema.messages)
      .where(eq(schema.messages.id, message.id));
    expect(kept!.body).toBe('buy cheap coins here');

    await rooms.silence(mod, roomId, { userId: a.sub, minutes: 60 });
    expect(await status(say(a, 'still here'))).toBe(403);
    expect(await rooms.get(a, roomId)).toMatchObject({
      canPost: false,
      notice: ROOM_COPY.silenced,
    });
    await rooms.silence(mod, roomId, { userId: a.sub, minutes: 0 });
    expect(await status(say(a, 'sorry'))).toBe(200);
    expect(await status(rooms.silence(mod, roomId, { userId: mod.sub, minutes: 5 }))).toBe(400);

    await rooms.setClosed(mod, roomId, true);
    try {
      expect(await status(say(a, 'hello?'))).toBe(403);
      expect(await bodies(a)).toContain('sorry'); // history stays readable
    } finally {
      await rooms.setClosed(mod, roomId, false);
    }

    const audit = await db
      .select({ action: schema.auditLog.action })
      .from(schema.auditLog)
      .where(eq(schema.auditLog.actorId, mod.sub));
    expect(audit.map((r) => r.action).sort()).toEqual([
      'room.closed',
      'room.message_removed',
      'room.player_silenced',
      'room.player_silenced',
      'room.reopened',
    ]);
  });

  it('stops a suspended player posting', async () => {
    const a = await person('suspended');
    const mod = await person('mod3', { plays: false, role: 'moderator' });
    await db.insert(schema.sanctions).values({
      id: uuidv7(),
      userId: a.sub,
      type: 'suspension',
      step: 2,
      reason: 'test',
      source: 'manual',
      issuedById: mod.sub,
      startsAt: new Date(Date.now() - 1000),
      endsAt: new Date(Date.now() + 3600_000),
    });
    expect(await status(say(a, 'let me in'))).toBe(403);
  });

  it('purges old room messages, keeping reported ones', async () => {
    const a = await person('old');
    const b = await person('keeper');
    const longAgo = new Date(Date.now() - 4000 * 86_400_000);
    const plain = await say(a, 'ancient', longAgo);
    const reported = await say(b, 'ancient but reported', longAgo);
    await rooms.report(a, roomId, reported.message.id, { reason: 'spam' });
    await moduleRef.get(RetentionService).purge({ screenshotDays: null, chatDays: 3900 });
    const left = await db
      .select({ id: schema.messages.id })
      .from(schema.messages)
      .where(inArray(schema.messages.id, [plain.message.id, reported.message.id]));
    expect(left.map((r) => r.id)).toEqual([reported.message.id]);
  });
});
