/**
 * Sprint 21 — staking on the board and in the match room: the rating-gap rule (ADR 0003
 * §4), stake filters and gaps on cards, staking info, and the match money summary.
 * Needs Postgres and Redis. Relay off; services called directly.
 */
process.env.NOTIFICATIONS_JOBS_DISABLED = 'true';
process.env.OUTBOX_RELAY_DISABLED = 'true';
process.env.CHAT_JOBS_DISABLED = 'true';
process.env.LEDGER_JOBS_DISABLED = 'true';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Test, TestingModule } from '@nestjs/testing';
import { v7 as uuidv7 } from 'uuid';
import { and, eq, inArray, or, sql } from 'drizzle-orm';

import { AppModule } from './app.module';
import type { AuthedUser } from './auth/jwt-auth.guard';
import { ChallengesService } from './challenges/challenges.service';
import { db, schema } from './db/client';
import { MatchesService } from './matches/matches.service';
import { FlagsService } from './wallet/flags.service';
import { WalletService } from './wallet/wallet.service';
import { signPayload } from './wallet/webhook-signature';
import { retryOnDeadlock } from './test-fixtures/retry';

const SECRET = 'sprint21-test-webhook-secret';

describe('Sprint 21 - staking on the board and in the match room', () => {
  let moduleRef: TestingModule;
  let challenges: ChallengesService;
  let wallet: WalletService;
  let matches: MatchesService;
  let flags: FlagsService;
  let gameId = '';
  let gameKey = '';
  let formatKey = '';
  const L = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const CUR = `X${L[Math.floor(Math.random() * 26)]}${L[Math.floor(Math.random() * 26)]}`;
  const STATE = `TestState-${uuidv7().slice(-6)}`;
  const userIds: string[] = [];
  const flagIds: string[] = [];
  let phone = Math.floor(Math.random() * 1_000_000);

  let slot = 0;

  async function player(name: string, rating: number) {
    const id = uuidv7();
    await db.insert(schema.users).values({
      id,
      phone: `+23497${(phone++).toString().padStart(8, '0')}`,
      displayName: `${name}_${id.slice(-6)}`,
      jurisdictionState: STATE,
      identityTier: 'tier2_kyc',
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
      data: { userId: id, currency: CUR, amountMinor: 100_000 },
    });
    await wallet.receiveWebhook('mock', body, {
      'raise-signature': signPayload(SECRET, body, Math.floor(Date.now() / 1000)),
    });
    return id;
  }
  const create = (posterId: string, stake: number, target?: string) =>
    challenges.createChallenge(posterId, {
      gameKey,
      formatKey,
      rules: '',
      // A slot of its own: a player cannot have two matches at the same time.
      startsAt: new Date(Date.now() + (2 + 2 * slot) * 3600_000).toISOString(),
      endsAt: new Date(Date.now() + (3 + 2 * slot++) * 3600_000).toISOString(),
      stakeAmountMinor: stake,
      currency: CUR,
      ...(target ? { targetPlayerId: target } : {}),
    });

  beforeAll(async () => {
    process.env.MOCK_PROVIDER_WEBHOOK_SECRET = SECRET;
    moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    await moduleRef.init();
    challenges = moduleRef.get(ChallengesService);
    wallet = moduleRef.get(WalletService);
    matches = moduleRef.get(MatchesService);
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
      params: {
        feeBps: 1000,
        payoutHoldHours: 48,
        stakeBands: [{ label: 'Low', minMinor: 100, maxMinor: 5_000 }],
      },
      active: true,
    });
    await db.insert(schema.stakeLimitRules).values({
      id: uuidv7(),
      scope: 'tier',
      key: 'tier2_kyc',
      currency: CUR,
      maxStakeMinor: 50_000,
    });
    for (const key of [`currency:${CUR}`, 'real_money_stakes']) {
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
        await tx.delete(schema.payoutReleases).where(eq(schema.payoutReleases.currency, CUR));
        await tx.delete(schema.ledgerHolds).where(eq(schema.ledgerHolds.currency, CUR));
        await tx.execute(sql`
          DELETE FROM ledger_entries WHERE transaction_id IN
            (SELECT id FROM ledger_transactions WHERE currency = ${CUR})`);
        await tx.execute(sql`
          DELETE FROM ledger_transactions WHERE currency = ${CUR} AND reverses_transaction_id IS NOT NULL`);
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
      });
      await db
        .delete(schema.pairingCounters)
        .where(
          or(
            inArray(schema.pairingCounters.userAId, userIds),
            inArray(schema.pairingCounters.userBId, userIds),
          ),
        );
      await db.delete(schema.gameProfiles).where(inArray(schema.gameProfiles.userId, userIds));
      await db.delete(schema.consentRecords).where(inArray(schema.consentRecords.userId, userIds));
      await db.delete(schema.users).where(inArray(schema.users.id, userIds));
    });
    delete process.env.MOCK_PROVIDER_WEBHOOK_SECRET;
    await moduleRef?.close();
  }, 60_000);

  it('staked accept: a 200+ gap needs a confirmation, a 400+ gap is blocked, free play never is', async () => {
    const strong = await player('gap_s', 1500);
    const mid = await player('gap_m', 1250);
    const weak = await player('gap_w', 1000);

    const c1 = await create(strong, 1_000);
    await expect(challenges.acceptChallenge(c1.id, mid)).rejects.toMatchObject({
      status: 409,
      response: { code: 'rating_gap_confirm', ratingGap: 250 },
    });
    const { matchId } = await challenges.acceptChallenge(c1.id, mid, { confirmRatingGap: true });
    expect(matchId).toBeTruthy();
    const [stored] = await db
      .select()
      .from(schema.challenges)
      .where(eq(schema.challenges.id, c1.id));
    expect(stored!.ratingGap).toBe(250);

    const c2 = await create(strong, 1_000);
    await expect(
      challenges.acceptChallenge(c2.id, weak, { confirmRatingGap: true }),
    ).rejects.toMatchObject({ status: 403, response: { code: 'rating_gap_blocked' } });

    await expect(create(strong, 1_000, weak)).rejects.toMatchObject({
      response: { code: 'rating_gap_blocked' },
    });
    const free = await create(strong, 0, weak); // free play is never blocked
    await challenges.acceptChallenge(free.id, weak);
  });

  it('the board filters by stake range and shows each viewer their gap to the poster', async () => {
    const poster = await player('brd_p', 1200);
    const viewer = await player('brd_v', 1000);
    const small = await create(poster, 2_000);
    const big = await create(poster, 20_000);
    const page = await challenges.listBoard(viewer, {
      status: 'open',
      limit: 50,
      game: gameKey,
      minStake: 100,
      maxStake: 5_000,
    });
    const ids = page.items.map((c) => c.id);
    expect(ids).toContain(small.id);
    expect(ids).not.toContain(big.id);
    const card = page.items.find((c) => c.id === small.id)!;
    expect(card.ratingGap).toBe(200);
    expect(card.stake.display).toMatch(/^20(\.00)? XAB|^20 /);
    const detail = await challenges.getChallenge(small.id, viewer);
    expect(detail!.ratingGap).toBe(200);
  });

  it('staking info explains whether and how this player can stake', async () => {
    const u = await player('info', 1000);
    const info = await wallet.stakingInfo(u, CUR);
    expect(info).toMatchObject({
      enabled: true,
      reason: null,
      capMinor: 50_000,
      availableMinor: 100_000,
      feeBps: 1000,
      payoutHoldHours: 48,
      stakeBands: [{ label: 'Low', minMinor: 100, maxMinor: 5_000 }],
    });
    await db
      .update(schema.users)
      .set({ identityTier: 'tier1_phone_verified' })
      .where(eq(schema.users.id, u));
    expect(await wallet.stakingInfo(u, CUR)).toMatchObject({
      enabled: false,
      reason: 'verify_identity',
      capMinor: 0,
    });
  });

  it('the match room shows stake, fee, winnings, the held stake and the pending payout', async () => {
    const a = await player('mr_a', 1000);
    const b = await player('mr_b', 1000);
    const c = await create(a, 10_000);
    const { matchId } = await challenges.acceptChallenge(c.id, b);
    const viewA = (await matches.getView(matchId, {
      sub: a,
      sid: 's',
      role: 'player',
    } as AuthedUser))!;
    expect(viewA.money).toEqual({
      currency: CUR,
      stakeMinor: 10_000,
      potMinor: 20_000,
      feeBps: 1000,
      feeMinor: 2_000,
      winningsMinor: 18_000,
      viewerStake: 'held',
      payout: null,
    });
    await wallet.handle({
      id: uuidv7(),
      type: 'match.confirmed',
      subjectId: matchId,
      payload: { matchId, winnerUserId: a, loserUserId: b, draw: false },
      createdAt: new Date(),
      processedAt: null,
    });
    const after = (await matches.getView(matchId, {
      sub: a,
      sid: 's',
      role: 'player',
    } as AuthedUser))!;
    expect(after.money).toMatchObject({
      viewerStake: 'released',
      payout: { status: 'pending', amountMinor: 18_000 },
    });
    const viewB = (await matches.getView(matchId, {
      sub: b,
      sid: 's',
      role: 'player',
    } as AuthedUser))!;
    expect(viewB.money).toMatchObject({ viewerStake: 'released', payout: null });

    // Free matches carry no money section.
    const f = await create(a, 0);
    const free = await challenges.acceptChallenge(f.id, b);
    const freeView = (await matches.getView(free.matchId, {
      sub: a,
      sid: 's',
      role: 'player',
    } as AuthedUser))!;
    expect(freeView.money).toBeNull();
  });
});
