/**
 * Stage 3 — tournaments end to end: hosting and review, paid registration, seeding, bracket
 * matches (hidden backing challenges), advancement from match events, best-of series,
 * replays, deadline double forfeits, cancellation refunds, prize settlement and payout.
 * Needs Postgres and Redis. Relay and jobs off; services and consumers called directly.
 */
process.env.NOTIFICATIONS_JOBS_DISABLED = 'true';
process.env.OUTBOX_RELAY_DISABLED = 'true';
process.env.CHAT_JOBS_DISABLED = 'true';
process.env.LEDGER_JOBS_DISABLED = 'true';
process.env.TOURNAMENT_JOBS_DISABLED = 'true';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Test, TestingModule } from '@nestjs/testing';
import { v7 as uuidv7 } from 'uuid';
import { and, asc, eq, inArray, isNull, or, sql } from 'drizzle-orm';

import { AppModule } from './app.module';
import type { AuthedUser } from './auth/jwt-auth.guard';
import { ChallengesService } from './challenges/challenges.service';
import { db, schema } from './db/client';
import { LedgerService } from './ledger/ledger.service';
import type { OutboxEvent } from './realtime/outbox-relay';
import { TournamentMoneyService } from './tournaments/tournament-money.service';
import { TournamentsService } from './tournaments/tournaments.service';
import type { CreateTournamentRequest } from './tournaments/tournaments.schemas';
import { NotificationsService } from './notifications/notifications.service';
import { FlagsService } from './wallet/flags.service';
import { WalletService } from './wallet/wallet.service';
import { signPayload } from './wallet/webhook-signature';
import { retryOnDeadlock } from './test-fixtures/retry';

const SECRET = 'tournaments-test-webhook-secret';
const DEPOSIT = 100_000;
const FEE = 1_000;

describe('Stage 3 - tournaments', () => {
  let moduleRef: TestingModule;
  let tournaments: TournamentsService;
  let money: TournamentMoneyService;
  let challenges: ChallengesService;
  let wallet: WalletService;
  let ledger: LedgerService;
  let flags: FlagsService;
  let gameKey = '';
  let formatKey = '';
  let gameId = '';
  const L = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const CUR = `T${L[Math.floor(Math.random() * 26)]}${L[Math.floor(Math.random() * 26)]}`;
  const STATE = `TestState-${uuidv7().slice(-6)}`;
  const userIds: string[] = [];
  const tournamentIds: string[] = [];
  const flagIds: string[] = [];
  let phone = Math.floor(Math.random() * 1_000_000);

  const authed = (sub: string, role: AuthedUser['role'] = 'player'): AuthedUser => ({
    sub,
    sid: uuidv7(),
    role,
  });

  async function user(name: string, rating: number, role: AuthedUser['role'] = 'player') {
    const id = uuidv7();
    await db.insert(schema.users).values({
      id,
      phone: `+23496${(phone++).toString().padStart(8, '0')}`,
      displayName: `${name}_${id.slice(-6)}`,
      jurisdictionState: STATE,
      identityTier: 'tier2_kyc',
      role,
    });
    userIds.push(id);
    await db
      .insert(schema.consentRecords)
      .values({ id: uuidv7(), userId: id, termsType: 'terms', termsVersion: '1.0' });
    await db
      .insert(schema.gameProfiles)
      .values({ id: uuidv7(), userId: id, gameId, inGameId: `${name}_${id.slice(-6)}`, rating });
    const body = JSON.stringify({
      id: uuidv7(),
      type: 'deposit.succeeded',
      data: { userId: id, currency: CUR, amountMinor: DEPOSIT },
    });
    await wallet.receiveWebhook('mock', body, {
      'raise-signature': signPayload(SECRET, body, Math.floor(Date.now() / 1000)),
    });
    return id;
  }

  const balance = (userId: string, type: 'user_available' | 'user_held' | 'user_pending') =>
    ledger.balance({ type, owner: userId }, CUR);

  function draft(over: Partial<CreateTournamentRequest> = {}): CreateTournamentRequest {
    const now = Date.now();
    return {
      gameKey,
      formatKey,
      title: `Cup ${uuidv7().slice(-6)}`,
      description: '',
      rules: 'Standard rules',
      format: 'single_elim',
      formatConfig: {},
      scheduleMode: 'round_deadline',
      roundHours: 24,
      minPlayers: 2,
      maxPlayers: 8,
      entryFeeMinor: FEE,
      currency: CUR,
      prizeTable: [
        { place: 1, bps: 7000 },
        { place: 2, bps: 3000 },
      ],
      registrationOpensAt: new Date(now - 3600_000).toISOString(),
      registrationClosesAt: new Date(now + 3600_000).toISOString(),
      // Far enough out that no background sweep (from another suite) starts it.
      startsAt: new Date(now + 48 * 3600_000).toISOString(),
      ...over,
    };
  }

  async function publish(host: AuthedUser, over: Partial<CreateTournamentRequest> = {}) {
    const { id } = await tournaments.create(host, draft(over));
    tournamentIds.push(id);
    await tournaments.submit(host, id);
    return id;
  }

  async function liveMatches(tournamentId: string) {
    return db
      .select({
        matchId: schema.tournamentMatches.matchId,
        nodeKey: schema.tournamentMatches.nodeKey,
        game: schema.tournamentMatches.game,
        challengeId: schema.matches.challengeId,
      })
      .from(schema.tournamentMatches)
      .innerJoin(schema.matches, eq(schema.matches.id, schema.tournamentMatches.matchId))
      .where(
        and(
          eq(schema.tournamentMatches.tournamentId, tournamentId),
          isNull(schema.tournamentMatches.appliedAt),
        ),
      )
      .orderBy(asc(schema.tournamentMatches.nodeKey), asc(schema.tournamentMatches.game));
  }

  async function sidesOf(matchId: string) {
    const rows = await db
      .select({ userId: schema.matchSides.userId, side: schema.matchSides.side })
      .from(schema.matchSides)
      .where(eq(schema.matchSides.matchId, matchId))
      .orderBy(asc(schema.matchSides.side));
    return rows.map((r) => r.userId) as [string, string];
  }

  /** What results.service would do on agreement: mark the match, then emit the event. */
  async function confirm(matchId: string, winnerUserId: string | null) {
    const [a, b] = await sidesOf(matchId);
    await db
      .update(schema.matches)
      .set({ status: 'awaiting_confirmation', resultSubmittedAt: new Date() })
      .where(eq(schema.matches.id, matchId));
    await db
      .update(schema.matches)
      .set({
        status: 'confirmed',
        confirmedAt: new Date(),
        winnerSide: winnerUserId === null ? null : winnerUserId === a ? 0 : 1,
        decidedVia: 'agreement',
      })
      .where(eq(schema.matches.id, matchId));
    const event = {
      id: uuidv7(),
      type: 'match.confirmed',
      subjectId: matchId,
      payload: {
        matchId,
        gameId,
        winnerUserId,
        loserUserId: winnerUserId === null ? null : winnerUserId === a ? b : a,
        draw: winnerUserId === null,
        participants: [a, b],
        via: 'agreement',
      },
    } as unknown as OutboxEvent;
    await tournaments.handle(event);
    return event;
  }

  /** Play every live match, the stronger (higher-rated) player winning. */
  async function playAll(tournamentId: string, rating: Map<string, number>) {
    for (let guard = 0; guard < 50; guard++) {
      const live = await liveMatches(tournamentId);
      if (live.length === 0) return;
      for (const m of live) {
        const [a, b] = await sidesOf(m.matchId);
        await confirm(m.matchId, rating.get(a)! >= rating.get(b)! ? a : b);
      }
    }
    throw new Error('tournament never finished');
  }

  const load = async (id: string) =>
    (await db.select().from(schema.tournaments).where(eq(schema.tournaments.id, id)))[0]!;

  beforeAll(async () => {
    process.env.MOCK_PROVIDER_WEBHOOK_SECRET = SECRET;
    moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    await moduleRef.init();
    tournaments = moduleRef.get(TournamentsService);
    money = moduleRef.get(TournamentMoneyService);
    challenges = moduleRef.get(ChallengesService);
    wallet = moduleRef.get(WalletService);
    ledger = moduleRef.get(LedgerService);
    flags = moduleRef.get(FlagsService);
    const [game] = await db.select().from(schema.games).where(eq(schema.games.key, 'efootball'));
    gameId = game!.id;
    gameKey = game!.key;
    const [format] = await db
      .select()
      .from(schema.gameFormats)
      .where(and(eq(schema.gameFormats.gameId, gameId), eq(schema.gameFormats.status, 'enabled')))
      .limit(1);
    formatKey = format!.key;
    await db.insert(schema.feeRules).values({
      id: uuidv7(),
      version: 1,
      currency: CUR,
      params: { feeBps: 1000, payoutHoldHours: 48 },
      active: true,
    });
    await db.insert(schema.stakeLimitRules).values({
      id: uuidv7(),
      scope: 'tier',
      key: 'tier2_kyc',
      currency: CUR,
      maxStakeMinor: 50_000,
    });
    for (const key of [
      `currency:${CUR}`,
      'real_money_stakes',
      'tournaments',
      'paid_tournaments',
      'player_hosted_tournaments',
    ]) {
      const id = uuidv7();
      await db
        .insert(schema.featureFlags)
        .values({ id, key, stage: '1', jurisdiction: STATE, enabled: true });
      flagIds.push(id);
    }
    flags.invalidate();
  }, 60_000);

  afterAll(async () => {
    await retryOnDeadlock(async () => {
      const cids = (
        await db
          .select({ id: schema.challenges.id })
          .from(schema.challenges)
          .where(
            or(
              inArray(schema.challenges.posterId, userIds),
              tournamentIds.length
                ? inArray(schema.challenges.competitionId, tournamentIds)
                : sql`false`,
            ),
          )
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
        if (tournamentIds.length) {
          await tx
            .delete(schema.tournamentMatches)
            .where(inArray(schema.tournamentMatches.tournamentId, tournamentIds));
          await tx
            .delete(schema.tournamentEntries)
            .where(inArray(schema.tournamentEntries.tournamentId, tournamentIds));
          await tx
            .delete(schema.outboxEvents)
            .where(inArray(schema.outboxEvents.subjectId, tournamentIds));
          await tx.delete(schema.auditLog).where(inArray(schema.auditLog.objectId, tournamentIds));
        }
        await tx.delete(schema.ledgerHolds).where(eq(schema.ledgerHolds.currency, CUR));
        await tx.execute(sql`
          DELETE FROM ledger_entries WHERE transaction_id IN
            (SELECT id FROM ledger_transactions WHERE currency = ${CUR})`);
        await tx.execute(sql`
          DELETE FROM ledger_transactions WHERE currency = ${CUR} AND reverses_transaction_id IS NOT NULL`);
        await tx
          .update(schema.tournaments)
          .set({ settleTransactionId: null })
          .where(eq(schema.tournaments.currency, CUR));
        await tx
          .delete(schema.ledgerTransactions)
          .where(eq(schema.ledgerTransactions.currency, CUR));
        await tx.delete(schema.ledgerAccounts).where(eq(schema.ledgerAccounts.currency, CUR));
        await tx
          .delete(schema.providerWebhookEvents)
          .where(sql`${schema.providerWebhookEvents.payload}->'data'->>'currency' = ${CUR}`);
        await tx.delete(schema.feeRules).where(eq(schema.feeRules.currency, CUR));
        await tx.delete(schema.stakeLimitRules).where(eq(schema.stakeLimitRules.currency, CUR));
        await tx.delete(schema.featureFlags).where(inArray(schema.featureFlags.id, flagIds));
        if (mids.length) {
          await tx
            .delete(schema.resultSubmissions)
            .where(inArray(schema.resultSubmissions.matchId, mids));
          await tx
            .delete(schema.matchParticipants)
            .where(inArray(schema.matchParticipants.matchId, mids));
          await tx.delete(schema.matchSides).where(inArray(schema.matchSides.matchId, mids));
          await tx.delete(schema.outboxEvents).where(inArray(schema.outboxEvents.subjectId, mids));
          await tx.delete(schema.matches).where(inArray(schema.matches.id, mids));
        }
        if (cids.length) {
          await tx.delete(schema.outboxEvents).where(inArray(schema.outboxEvents.subjectId, cids));
          await tx.delete(schema.challenges).where(inArray(schema.challenges.id, cids));
        }
        if (tournamentIds.length) {
          await tx.delete(schema.tournaments).where(inArray(schema.tournaments.id, tournamentIds));
        }
        await tx.delete(schema.auditLog).where(inArray(schema.auditLog.actorId, userIds));
        await tx
          .delete(schema.organizerApplications)
          .where(inArray(schema.organizerApplications.userId, userIds));
      });
      await db.delete(schema.gameProfiles).where(inArray(schema.gameProfiles.userId, userIds));
      await db.delete(schema.consentRecords).where(inArray(schema.consentRecords.userId, userIds));
      await db.delete(schema.users).where(inArray(schema.users.id, userIds));
    });
    delete process.env.MOCK_PROVIDER_WEBHOOK_SECRET;
    await moduleRef?.close();
  }, 60_000);

  it('runs a paid single-elimination event from registration to payout', async () => {
    const admin = authed(await user('t_admin', 1000, 'admin'), 'admin');
    const rating = new Map<string, number>();
    const players: string[] = [];
    for (const [i, r] of [1600, 1400, 1200, 1000].entries()) {
      const id = await user(`se_${i}`, r);
      rating.set(id, r);
      players.push(id);
    }
    const id = await publish(admin);
    expect((await load(id)).status).toBe('registration_open'); // staff skip review

    for (const p of players) await tournaments.register(p, id);
    expect(await balance(players[0]!, 'user_available')).toBe(DEPOSIT - FEE);
    expect(await balance(players[0]!, 'user_held')).toBe(FEE);
    // Registering twice is a no-op; withdrawing refunds; re-joining holds again.
    await tournaments.register(players[0]!, id);
    expect(await balance(players[0]!, 'user_held')).toBe(FEE);
    await tournaments.withdraw(players[3]!, id);
    expect(await balance(players[3]!, 'user_available')).toBe(DEPOSIT);
    await tournaments.register(players[3]!, id);
    expect(await balance(players[3]!, 'user_held')).toBe(FEE);

    expect(await tournaments.start(id)).toBe('started');
    const t = await load(id);
    expect(t.status).toBe('in_progress');
    const live = await liveMatches(id);
    expect(live).toHaveLength(2);
    // Seed 1 (1600) meets seed 4 (1000).
    const firstSides = await sidesOf(live[0]!.matchId);
    expect(new Set(firstSides)).toEqual(new Set([players[0], players[3]]));

    // Backing challenges stay hidden and cannot be cancelled as challenges.
    const board = await challenges.listBoard(players[0]!, {
      status: 'all',
      mine: 'true',
      limit: 50,
    } as never);
    expect(board.items.some((c) => c.id === live[0]!.challengeId)).toBe(false);
    await expect(
      challenges.cancelChallenge(live[0]!.challengeId, firstSides[0]),
    ).rejects.toMatchObject({
      status: 409,
    });

    // Semi-finals; a redelivered event changes nothing.
    const [a0, b0] = await sidesOf(live[0]!.matchId);
    const evt = await confirm(live[0]!.matchId, rating.get(a0)! > rating.get(b0)! ? a0 : b0);
    await tournaments.handle(evt);
    await playAll(id, rating);

    const done = await load(id);
    expect(done.status).toBe('completed');
    const entries = await db
      .select()
      .from(schema.tournamentEntries)
      .where(eq(schema.tournamentEntries.tournamentId, id));
    const placeOf = (u: string) => entries.find((e) => e.userId === u)!.finalPlace;
    expect(placeOf(players[0]!)).toBe(1);
    expect(placeOf(players[1]!)).toBe(2);

    // Pot 4000, fee 10% = 400, pool 3600 → 70/30 = 2520 / 1080, into pending.
    const awards = await money.settle(id);
    expect(awards).toHaveLength(2);
    expect(await balance(players[0]!, 'user_pending')).toBe(2520);
    expect(await balance(players[1]!, 'user_pending')).toBe(1080);
    expect(await balance(players[2]!, 'user_held')).toBe(0);
    expect(await money.settle(id)).toBeNull(); // settles once

    // Not before the dispute window; then pending → available.
    expect(await money.releaseDuePrizes(new Date())).toBe(0);
    await money.releaseDuePrizes(new Date(Date.now() + 49 * 3600_000));
    expect(await balance(players[0]!, 'user_available')).toBe(DEPOSIT - FEE + 2520);
    expect(await balance(players[0]!, 'user_pending')).toBe(0);
    expect(
      (await ledger.checkInvariants()).issues.filter((i) => i.kind !== 'currency_not_zero'),
    ).toEqual([]);
  });

  it('any player can host while player hosting is on; their events go to staff review', async () => {
    const admin = authed(await user('t_admin2', 1000, 'admin'), 'admin');
    const host = authed(await user('t_host', 1000));

    // Switched off: players cannot host (staff still can).
    const setHosting = async (enabled: boolean, key = 'player_hosted_tournaments') => {
      await db
        .update(schema.featureFlags)
        .set({ enabled })
        .where(and(inArray(schema.featureFlags.id, flagIds), eq(schema.featureFlags.key, key)));
      flags.invalidate();
    };
    // Tournaments off altogether: nobody is offered the form, staff included.
    await setHosting(false, 'tournaments');
    try {
      expect(await tournaments.canHost(host)).toBe(false);
      expect(await tournaments.canHost(admin)).toBe(false);
    } finally {
      await setHosting(true, 'tournaments');
    }
    await setHosting(false);
    try {
      await expect(tournaments.create(host, draft())).rejects.toMatchObject({
        response: { code: 'hosting_disabled' },
      });
      expect(await tournaments.canHost(host)).toBe(false);
      expect(await tournaments.canHost(admin)).toBe(true);
    } finally {
      await setHosting(true);
    }

    // Switched on: no organizer application needed.
    expect(await tournaments.canHost(host)).toBe(true);
    const { id } = await tournaments.create(host, draft());
    tournamentIds.push(id);
    expect((await tournaments.submit(host, id)).status).toBe('pending_review');
    const other = authed(await user('t_other', 1000));
    await expect(tournaments.get(id, other)).rejects.toMatchObject({ status: 404 });
    await tournaments.review(admin, id, true, 'Looks good');
    expect((await load(id)).status).toBe('registration_open');
    const open = await tournaments.list(other.sub, { view: 'upcoming', limit: 50 });
    expect(open.items.map((t) => t.id)).toContain(id);
  });

  it('opens a free player-hosted event at once, but not for a suspended host', async () => {
    const host = authed(await user('t_freehost', 1000));
    const joiner = await user('t_freejoin', 1000);
    const { id } = await tournaments.create(host, draft({ entryFeeMinor: 0 }));
    tournamentIds.push(id);
    expect((await tournaments.submit(host, id)).status).toBe('registration_open');
    const open = await tournaments.list(joiner, { view: 'upcoming', limit: 50 });
    expect(open.items.map((t) => t.id)).toContain(id);
    await tournaments.register(joiner, id);

    const second = await tournaments.create(host, draft({ entryFeeMinor: 0 }));
    tournamentIds.push(second.id);
    const sanctionId = uuidv7();
    await db.insert(schema.sanctions).values({
      id: sanctionId,
      userId: host.sub,
      type: 'suspension',
      step: 2,
      reason: 'test',
      startsAt: new Date(Date.now() - 1000),
      endsAt: new Date(Date.now() + 3600_000),
    });
    try {
      await expect(tournaments.submit(host, second.id)).rejects.toMatchObject({ status: 403 });
      expect((await load(second.id)).status).toBe('draft');
    } finally {
      await db.delete(schema.sanctions).where(eq(schema.sanctions.id, sanctionId));
    }
  });

  it('tells staff about a paid event waiting for review', async () => {
    const admin = authed(await user('t_admin_alert', 1000, 'admin'), 'admin');
    const host = authed(await user('t_paidhost', 1000));
    const id = await publish(host);
    const [event] = await db
      .select()
      .from(schema.outboxEvents)
      .where(
        and(
          eq(schema.outboxEvents.subjectId, id),
          eq(schema.outboxEvents.type, 'tournament.submitted'),
        ),
      );
    await moduleRef.get(NotificationsService).fromEvent(event!);
    const sent = (userId: string) =>
      db
        .select()
        .from(schema.notifications)
        .where(
          and(
            eq(schema.notifications.userId, userId),
            eq(schema.notifications.type, 'tournament_review_needed'),
          ),
        );
    expect(await sent(admin.sub)).toHaveLength(1);
    expect(await sent(host.sub)).toHaveLength(0);
  });

  it('refuses dates that passed, on submit and on approval, until the host moves them', async () => {
    const admin = authed(await user('t_admin_dates', 1000, 'admin'), 'admin');
    const host = authed(await user('t_datehost', 1000));
    const past = { registrationClosesAt: new Date(Date.now() - 60_000).toISOString() };
    const closed = { response: { problems: ['registration_already_closed'] } };
    const { id } = await tournaments.create(host, draft(past));
    tournamentIds.push(id);
    await expect(tournaments.submit(host, id)).rejects.toMatchObject(closed);
    await tournaments.update(host, id, {
      registrationClosesAt: new Date(Date.now() + 3600_000).toISOString(),
    });
    expect((await tournaments.submit(host, id)).status).toBe('pending_review');

    // Registration passes while it waits: staff cannot open it, only send it back.
    await db
      .update(schema.tournaments)
      .set({ registrationClosesAt: new Date(past.registrationClosesAt) })
      .where(eq(schema.tournaments.id, id));
    await expect(tournaments.review(admin, id, true)).rejects.toMatchObject(closed);
    await tournaments.review(admin, id, false, 'Move the dates');
    expect((await load(id)).status).toBe('draft');
  });

  it('refunds every entry fee when an event is cancelled', async () => {
    const admin = authed(await user('t_admin3', 1000, 'admin'), 'admin');
    const p1 = await user('c_1', 1000);
    const p2 = await user('c_2', 1000);
    const id = await publish(admin);
    await tournaments.register(p1, id);
    await tournaments.register(p2, id);
    await tournaments.cancel(admin, id, 'Venue problem');
    expect((await load(id)).status).toBe('cancelled');
    expect(await balance(p1, 'user_available')).toBe(DEPOSIT);
    expect(await balance(p2, 'user_held')).toBe(0);
  });

  it('cancels and refunds when too few players join', async () => {
    const admin = authed(await user('t_admin4', 1000, 'admin'), 'admin');
    const p1 = await user('m_1', 1000);
    const id = await publish(admin, { minPlayers: 2 });
    await tournaments.register(p1, id);
    expect(await tournaments.start(id)).toBe('cancelled');
    expect(await balance(p1, 'user_available')).toBe(DEPOSIT);
  });

  it('plays best-of-3 series and replays drawn elimination games', async () => {
    const admin = authed(await user('t_admin5', 1000, 'admin'), 'admin');
    const p1 = await user('bo_1', 1500);
    const p2 = await user('bo_2', 1000);
    const id = await publish(admin, { entryFeeMinor: 0, formatConfig: { bestOf: 3 } });
    await tournaments.register(p1, id);
    await tournaments.register(p2, id);
    await tournaments.start(id);

    let [m] = await liveMatches(id);
    await confirm(m!.matchId, null); // draw → replayed as game 2
    [m] = await liveMatches(id);
    expect(m!.game).toBe(2);
    await confirm(m!.matchId, p2); // 0–1
    [m] = await liveMatches(id);
    await confirm(m!.matchId, p1); // 1–1
    [m] = await liveMatches(id);
    expect(m!.game).toBe(4);
    await confirm(m!.matchId, p1); // 2–1
    const t = await load(id);
    expect(t.status).toBe('completed');
    const final = (t.bracket as { nodes: { key: string; score: unknown }[] }).nodes.find(
      (n) => n.key === 'W1-0',
    );
    expect(final!.score).toEqual({ a: 2, b: 1 });
  });

  it('a Swiss event keeps moving when nobody reports by the deadline', async () => {
    const admin = authed(await user('t_admin6', 1000, 'admin'), 'admin');
    const ps: string[] = [];
    for (let i = 0; i < 4; i++) ps.push(await user(`sw_${i}`, 1000 + i * 100));
    const id = await publish(admin, {
      entryFeeMinor: 0,
      format: 'swiss',
      formatConfig: { swissRounds: 2 },
      prizeTable: [{ place: 1, bps: 10_000 }],
    });
    for (const p of ps) await tournaments.register(p, id);
    await tournaments.start(id);
    expect(await liveMatches(id)).toHaveLength(2);

    // Round 1: nobody reports → double forfeits; round 2 is paired.
    expect(await tournaments.expireDueMatches(new Date(Date.now() + 25 * 3600_000))).toBe(2);
    const round2 = await liveMatches(id);
    expect(round2).toHaveLength(2);
    for (const m of round2) await confirm(m.matchId, null); // draws count in Swiss
    const t = await load(id);
    expect(t.status).toBe('completed');
    const entries = await db
      .select()
      .from(schema.tournamentEntries)
      .where(eq(schema.tournamentEntries.tournamentId, id));
    expect(entries.every((e) => e.finalPlace === 1)).toBe(true); // all level: shared first
  });

  it('a disqualified player loses their open match and their fee stays in the pool', async () => {
    const admin = authed(await user('t_admin7', 1000, 'admin'), 'admin');
    const p1 = await user('dq_1', 1200);
    const p2 = await user('dq_2', 1000);
    const id = await publish(admin, { prizeTable: [{ place: 1, bps: 10_000 }] });
    await tournaments.register(p1, id);
    await tournaments.register(p2, id);
    await tournaments.start(id);
    await tournaments.disqualify(admin, id, p1, 'Cheating');
    expect((await load(id)).status).toBe('completed');
    await money.settle(id);
    // Pot 2000, fee 200 → p2 wins 1800.
    expect(await balance(p2, 'user_pending')).toBe(1800);
    expect(await balance(p1, 'user_pending')).toBe(0);
  });
});
