/**
 * Tester feedback 2026-12-07: challenge expiry follows the start time, players cannot be
 * booked into overlapping matches, unplayed matches are voided and refunded, and every way
 * a challenge or match ends is notified.
 */
process.env.NOTIFICATIONS_JOBS_DISABLED = 'true';
process.env.OUTBOX_RELAY_DISABLED = 'true';
process.env.CHAT_JOBS_DISABLED = 'true';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ConflictException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { v7 as uuidv7 } from 'uuid';
import { and, eq, inArray, or, sql } from 'drizzle-orm';

import { AppModule } from './app.module';
import { db, schema } from './db/client';
import { ChallengesService } from './challenges/challenges.service';
import { NotificationsService } from './notifications/notifications.service';
import { expireDueChallenges } from './challenges/challenges.expiry.worker';
import { voidUnplayedMatches } from './matches/match-unplayed';
import type { AcceptanceWindow } from './challenges/acceptance';
import { holdRelay } from './test-fixtures/hold-relay';
import { retryOnDeadlock } from './test-fixtures/retry';

const H = 3600_000;

describe('Challenge lifecycle (expiry, overlap, unplayed matches, notices)', () => {
  let moduleRef: TestingModule;
  let challenges: ChallengesService;
  let notifications: NotificationsService;
  let gameKey = '';
  let formatKey = '';
  let gameId = '';
  const userIds: string[] = [];
  let phone = Math.floor(Math.random() * 1_000_000);
  const tag = uuidv7().slice(-4);

  async function player(name: string) {
    const id = uuidv7();
    await db.insert(schema.users).values({
      id,
      phone: `+23495${(phone++).toString().padStart(8, '0')}`,
      displayName: `${name}${tag}`,
    });
    userIds.push(id);
    await db
      .insert(schema.consentRecords)
      .values({ id: uuidv7(), userId: id, termsType: 'terms', termsVersion: '1.0' });
    await db
      .insert(schema.gameProfiles)
      .values({ id: uuidv7(), userId: id, gameId, inGameId: `${name}${tag}` });
    return id;
  }

  /** A challenge whose play window is [fromH, toH) hours from now. */
  const post = (
    posterId: string,
    fromH: number,
    toH: number,
    opts: { target?: string; window?: AcceptanceWindow } = {},
  ) =>
    challenges.createChallenge(posterId, {
      gameKey,
      formatKey,
      rules: '',
      startsAt: new Date(Date.now() + fromH * H).toISOString(),
      endsAt: new Date(Date.now() + toH * H).toISOString(),
      ...(opts.target ? { targetPlayerId: opts.target } : {}),
      ...(opts.window ? { acceptanceWindow: opts.window } : {}),
    });

  const challengeRow = async (id: string) =>
    (await db.select().from(schema.challenges).where(eq(schema.challenges.id, id)))[0]!;

  const eventsFor = (subjectId: string, type: string) =>
    db
      .select()
      .from(schema.outboxEvents)
      .where(and(eq(schema.outboxEvents.subjectId, subjectId), eq(schema.outboxEvents.type, type)));

  /** Run the notifications consumer on this subject's events of this type. */
  async function notify(subjectId: string, type: string) {
    for (const ev of await eventsFor(subjectId, type)) await notifications.fromEvent(ev);
  }

  const inbox = async (userId: string) =>
    db.select().from(schema.notifications).where(eq(schema.notifications.userId, userId));
  const types = async (userId: string) => (await inbox(userId)).map((n) => n.type);

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    challenges = moduleRef.get(ChallengesService);
    notifications = moduleRef.get(NotificationsService);
    const [game] = await db.select().from(schema.games).where(eq(schema.games.key, 'efootball'));
    const [format] = await db
      .select()
      .from(schema.gameFormats)
      .where(and(eq(schema.gameFormats.gameId, game!.id), eq(schema.gameFormats.status, 'enabled')))
      .limit(1);
    gameId = game!.id;
    gameKey = game!.key;
    formatKey = format!.key;
  }, 60_000);

  afterAll(async () => {
    if (userIds.length === 0) return moduleRef?.close();
    await retryOnDeadlock(async () => {
      const cids = (
        await db
          .select({ id: schema.challenges.id })
          .from(schema.challenges)
          .where(inArray(schema.challenges.posterId, userIds))
      ).map((c) => c.id);
      const mids = cids.length
        ? (
            await db
              .select({ id: schema.matches.id })
              .from(schema.matches)
              .where(inArray(schema.matches.challengeId, cids))
          ).map((m) => m.id)
        : [];
      await db.transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL raise.allow_purge = 'on'`);
        await tx.delete(schema.notifications).where(inArray(schema.notifications.userId, userIds));
        await tx
          .delete(schema.notificationPreferences)
          .where(inArray(schema.notificationPreferences.userId, userIds));
        const subjects = [...cids, ...mids];
        if (subjects.length)
          await tx
            .delete(schema.outboxEvents)
            .where(inArray(schema.outboxEvents.subjectId, subjects));
        if (mids.length) {
          const convIds = (
            await tx
              .select({ id: schema.conversations.id })
              .from(schema.conversations)
              .where(inArray(schema.conversations.matchId, mids))
          ).map((c) => c.id);
          if (convIds.length)
            await tx
              .delete(schema.messages)
              .where(inArray(schema.messages.conversationId, convIds));
          await tx.delete(schema.conversations).where(inArray(schema.conversations.matchId, mids));
          await tx.delete(schema.matches).where(inArray(schema.matches.id, mids));
        }
        if (cids.length) {
          await tx.delete(schema.ledgerHolds).where(inArray(schema.ledgerHolds.challengeId, cids));
          await tx.delete(schema.challenges).where(inArray(schema.challenges.id, cids));
        }
        await tx
          .delete(schema.pairingCounters)
          .where(
            or(
              inArray(schema.pairingCounters.userAId, userIds),
              inArray(schema.pairingCounters.userBId, userIds),
            ),
          );
        await tx.delete(schema.gameProfiles).where(inArray(schema.gameProfiles.userId, userIds));
        await tx
          .delete(schema.consentRecords)
          .where(inArray(schema.consentRecords.userId, userIds));
        await tx.delete(schema.users).where(inArray(schema.users.id, userIds));
      });
    });
    await moduleRef?.close();
  }, 60_000);

  // ------------------------------------------------------------ expiry

  it('closes acceptance at the start time by default, and at the chosen window otherwise', async () => {
    const a = await player('exa');
    const before = Date.now();
    const { id: soon } = await post(a, 2, 3);
    expect((await challengeRow(soon)).acceptanceDeadline.getTime()).toBe(
      (await challengeRow(soon)).startsAt.getTime(),
    );
    const { id: later } = await post(a, 72, 73);
    const capped = (await challengeRow(later)).acceptanceDeadline.getTime() - before;
    expect(capped).toBeGreaterThanOrEqual(24 * H - 5_000);
    expect(capped).toBeLessThanOrEqual(24 * H + 5_000);
    const { id: short } = await post(a, 5, 6, { window: '30m' });
    const span = (await challengeRow(short)).acceptanceDeadline.getTime() - before;
    expect(Math.abs(span - H / 2)).toBeLessThan(5_000);
  });

  it('refuses to accept once the start time has passed', async () => {
    const a = await player('sta');
    const b = await player('stb');
    const { id } = await post(a, 2, 3);
    // An older challenge (48h window) whose start came before its deadline.
    await db
      .update(schema.challenges)
      .set({
        startsAt: new Date(Date.now() - 60_000),
        acceptanceDeadline: new Date(Date.now() + H),
      })
      .where(eq(schema.challenges.id, id));
    await expect(challenges.acceptChallenge(id, b)).rejects.toThrow(/start time has passed/);
  });

  it('tells the poster when a challenge expires', async () => {
    const a = await player('xpa');
    const { id } = await post(a, 2, 3);
    await db
      .update(schema.challenges)
      .set({ acceptanceDeadline: new Date(Date.now() - 1000) })
      .where(eq(schema.challenges.id, id));
    expect(await expireDueChallenges(eq(schema.challenges.id, id))).toEqual([id]);
    await notify(id, 'challenge.expired');
    expect(await types(a)).toContain('challenge_expired');
  });

  it('warns the poster and the invited player before a short challenge expires', async () => {
    const a = await player('wra');
    const b = await player('wrb');
    const { id } = await post(a, 5, 6, { target: b, window: '30m' });
    // 30 minutes left: too early for a 30-minute challenge's 10-minute warning.
    await notifications.notifyExpiring();
    expect(await types(a)).not.toContain('challenge_expiring');
    await db
      .update(schema.challenges)
      .set({ acceptanceDeadline: new Date(Date.now() + 5 * 60_000) })
      .where(eq(schema.challenges.id, id));
    await notifications.notifyExpiring();
    expect(await types(a)).toContain('challenge_expiring');
    const forB = (await inbox(b)).find((n) => n.type === 'challenge_expiring');
    expect(forB?.title).toBe(`wra${tag}'s challenge expires soon`);
  });

  // ------------------------------------------------------------ overlap

  it('blocks a new challenge over an agreed match, but not at another time', async () => {
    const a = await player('ova');
    const b = await player('ovb');
    const { id } = await post(a, 2, 3);
    await challenges.acceptChallenge(id, b);
    await expect(post(a, 2.5, 3.5)).rejects.toBeInstanceOf(ConflictException);
    await expect(post(a, 4, 5)).resolves.toHaveProperty('id');
  });

  it('refuses an accept that clashes with the acceptor’s own match', async () => {
    const a = await player('oaa');
    const b = await player('oab');
    const c = await player('oac');
    const { id } = await post(a, 2, 3);
    await challenges.acceptChallenge(id, b);
    const { id: other } = await post(c, 2.2, 3);
    await expect(challenges.acceptChallenge(other, b)).rejects.toThrow(/You already have a match/);
  });

  it('closes the players’ other open challenges for the same slot and tells the poster', async () => {
    const a = await player('cla');
    const b = await player('clb');
    const t = await player('clt');
    const { id: x } = await post(a, 2, 3);
    const { id: y } = await post(a, 2.5, 3.5, { target: t });
    const { id: z } = await post(a, 5, 6);
    const { id: bOwn } = await post(b, 1.5, 2.5);
    await challenges.acceptChallenge(x, b);
    expect((await challengeRow(y)).status).toBe('cancelled');
    expect((await challengeRow(bOwn)).status).toBe('cancelled');
    expect((await challengeRow(z)).status).toBe('open');
    const [ev] = await eventsFor(y, 'challenge.cancelled');
    expect(ev?.payload).toMatchObject({ reason: 'overlap', matchId: null });
    await notify(y, 'challenge.cancelled');
    expect(await types(a)).toContain('challenge_closed');
    const forT = (await inbox(t)).find((n) => n.type === 'challenge_cancelled');
    expect(forT?.title).toBe(`cla${tag}'s challenge is no longer available`);
  });

  it('two simultaneous accepts cannot book one player into overlapping matches', async () => {
    const p1 = await player('rc1');
    const p2 = await player('rc2');
    const acceptor = await player('rca');
    const { id: x } = await post(p1, 2, 3);
    const { id: y } = await post(p2, 2.5, 3.5);
    const results = await Promise.allSettled([
      challenges.acceptChallenge(x, acceptor),
      challenges.acceptChallenge(y, acceptor),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(rejected.reason).toBeInstanceOf(ConflictException);
  });

  it('expires an older open challenge once its start time passes', async () => {
    const a = await player('lga');
    const { id } = await post(a, 2, 3);
    await db
      .update(schema.challenges)
      .set({
        startsAt: new Date(Date.now() - 60_000),
        acceptanceDeadline: new Date(Date.now() + 40 * H),
      })
      .where(eq(schema.challenges.id, id));
    expect(await expireDueChallenges(eq(schema.challenges.id, id))).toEqual([id]);
  });

  // ------------------------------------------------------------ cancellations

  it('tells the opponent when an agreed match is cancelled', async () => {
    const a = await player('lca');
    const b = await player('lcb');
    const { id } = await post(a, 2, 3);
    await challenges.acceptChallenge(id, b);
    await challenges.cancelChallenge(id, a);
    await notify(id, 'challenge.cancelled');
    expect(await types(b)).toContain('match_cancelled');
    expect(await types(a)).not.toContain('match_cancelled');
  });

  // ------------------------------------------------------------ unplayed matches

  it('warns, then voids and refunds a match nobody played', async () => {
    const a = await player('una');
    const b = await player('unb');
    const { id } = await post(a, 2, 3);
    const { matchId } = await challenges.acceptChallenge(id, b);

    await db
      .update(schema.matches)
      .set({ resultDeadline: new Date(Date.now() + H) })
      .where(eq(schema.matches.id, matchId));
    await notifications.notifyUnplayed();
    expect(await types(a)).toContain('match_unplayed_warning');
    expect(await types(b)).toContain('match_unplayed_warning');

    await db
      .update(schema.matches)
      .set({ resultDeadline: new Date(Date.now() - 1000) })
      .where(eq(schema.matches.id, matchId));
    expect(await voidUnplayedMatches()).toContain(matchId);
    const [m] = await db.select().from(schema.matches).where(eq(schema.matches.id, matchId));
    expect(m).toMatchObject({ status: 'voided', decidedVia: 'unplayed' });
    const [ev] = await eventsFor(matchId, 'match.voided');
    expect(ev?.payload).toMatchObject({ reason: 'unplayed' });
    await notify(matchId, 'match.voided');
    expect(await types(a)).toContain('match_voided_unplayed');
    expect(await types(b)).toContain('match_voided_unplayed');
  });

  it('leaves a match alone once someone has submitted a result', async () => {
    const a = await player('usa');
    const b = await player('usb');
    const { id } = await post(a, 2, 3);
    const { matchId } = await challenges.acceptChallenge(id, b);
    const [side] = await db
      .select()
      .from(schema.matchSides)
      .where(and(eq(schema.matchSides.matchId, matchId), eq(schema.matchSides.userId, a)));
    await db.insert(schema.resultSubmissions).values({
      id: uuidv7(),
      matchId,
      submitterId: a,
      matchSideId: side!.id,
      kind: 'result',
      result: 'win',
      score: { self: 2, opponent: 1 },
    });
    await db
      .update(schema.matches)
      .set({ resultDeadline: new Date(Date.now() - 1000) })
      .where(eq(schema.matches.id, matchId));
    expect(await voidUnplayedMatches()).not.toContain(matchId);
  });

  // ------------------------------------------------------------ board alerts

  describe('board alerts', () => {
    // Every open challenge alerts every opted-in player of the game, so a relay in a parallel
    // test file would add its own alerts to these players and throw the counts off.
    let resumeRelays: (() => void) | undefined;
    beforeAll(async () => {
      resumeRelays = await holdRelay('notifications');
    });
    afterAll(() => resumeRelays?.());

    it('alerts only opted-in players of that game about open challenges, batched per game', async () => {
      const poster = await player('bpa');
      const fan = await player('bpf');
      const quiet = await player('bpq');
      await db
        .insert(schema.notificationPreferences)
        .values({ userId: fan, type: 'board_challenge_new', push: true, email: false });
      const { id: first } = await post(poster, 2, 3);
      await notify(first, 'challenge.created');
      const { id: second } = await post(poster, 4, 5);
      await notify(second, 'challenge.created');
      const alerts = (await inbox(fan)).filter((n) => n.type === 'board_challenge_new');
      expect(alerts).toHaveLength(1);
      expect(alerts[0]!.groupCount).toBe(2);
      expect(alerts[0]!.title).toBe('2 new eFootball challenges');
      expect(await types(quiet)).not.toContain('board_challenge_new');
      expect(await types(poster)).not.toContain('board_challenge_new');
    });

    it('pushes board alerts at most once per game per 30 minutes, even after one is read', async () => {
      const poster = await player('bga');
      const fan = await player('bgf');
      await db
        .insert(schema.notificationPreferences)
        .values({ userId: fan, type: 'board_challenge_new', push: true, email: false });
      const pushTries = async (notificationId: string) =>
        db
          .select()
          .from(schema.deliveryAttempts)
          .where(
            and(
              eq(schema.deliveryAttempts.notificationId, notificationId),
              eq(schema.deliveryAttempts.channel, 'push'),
            ),
          );

      const { id: first } = await post(poster, 2, 3);
      await notify(first, 'challenge.created');
      const [alert] = (await inbox(fan)).filter((n) => n.type === 'board_challenge_new');
      expect(await pushTries(alert!.id)).not.toHaveLength(0);

      // The player opens it; a new challenge minutes later lands in the inbox, unpushed.
      await notifications.markRead({ sub: fan } as never, 'all');
      const { id: second } = await post(poster, 4, 5);
      await notify(second, 'challenge.created');
      const alerts = (await inbox(fan)).filter((n) => n.type === 'board_challenge_new');
      expect(alerts).toHaveLength(2);
      const fresh = alerts.find((n) => n.id !== alert!.id)!;
      expect(fresh.readAt).toBeNull();
      expect(await pushTries(fresh.id)).toHaveLength(0);
    });

    it('skips board alerts for a game the player switched off', async () => {
      const poster = await player('bxa');
      const fan = await player('bxf');
      await db
        .insert(schema.notificationPreferences)
        .values({ userId: fan, type: 'board_challenge_new', push: true, email: false });
      await notifications.updateSettings({ sub: fan } as never, {
        boardGames: [{ gameId, on: false }],
      });
      const settings = await notifications.getSettings({ sub: fan } as never);
      expect(settings.boardGames.find((g) => g.gameId === gameId)?.on).toBe(false);
      const { id } = await post(poster, 2, 3);
      await notify(id, 'challenge.created');
      expect(await types(fan)).not.toContain('board_challenge_new');
    });
  });
});
