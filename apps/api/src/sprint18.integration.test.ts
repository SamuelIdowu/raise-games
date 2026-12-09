/**
 * Sprint 18 — wallet core on the mock provider: stakes held inside create/accept, refunds
 * for challenges that close unaccepted, winnings pending until the dispute window closes,
 * reversal after payout, and the player's wallet read API. Needs Postgres and Redis.
 *
 * The outbox relay is off so the test drives the wallet consumer itself, step by step.
 * Isolation as in Sprint 13: a random X-range test currency and a test-only state.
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
import { ChallengesService } from './challenges/challenges.service';
import { db, schema } from './db/client';
import { LedgerService } from './ledger/ledger.service';
import type { OutboxEvent } from './realtime/outbox-relay';
import { FlagsService } from './wallet/flags.service';
import { PayoutsService } from './wallet/payouts.service';
import { WalletAccountController } from './wallet/wallet-account.controller';
import { WalletAccountService } from './wallet/wallet-account.service';
import { WalletService } from './wallet/wallet.service';
import { signPayload } from './wallet/webhook-signature';
import { retryOnDeadlock } from './test-fixtures/retry';

const SECRET = 'sprint18-test-webhook-secret';

describe('Sprint 18 - wallet core', () => {
  let moduleRef: TestingModule;
  let ledger: LedgerService;
  let wallet: WalletService;
  let payouts: PayoutsService;
  let account: WalletAccountService;
  let challenges: ChallengesService;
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

  async function player(name: string) {
    const id = uuidv7();
    await db.insert(schema.users).values({
      id,
      phone: `+23494${(phone++).toString().padStart(8, '0')}`,
      displayName: `${name}_${id.slice(-6)}`,
      jurisdictionState: STATE,
      identityTier: 'tier1_phone_verified',
    });
    userIds.push(id);
    await db
      .insert(schema.consentRecords)
      .values({ id: uuidv7(), userId: id, termsType: 'terms', termsVersion: '1.0' });
    await db
      .insert(schema.gameProfiles)
      .values({ id: uuidv7(), userId: id, gameId, inGameId: `${name}_${id.slice(-6)}` });
    return id;
  }

  async function deposit(userId: string, amountMinor: number) {
    const body = JSON.stringify({
      id: uuidv7(),
      type: 'deposit.succeeded',
      data: { userId, currency: CUR, amountMinor },
    });
    await wallet.receiveWebhook('mock', body, {
      'raise-signature': signPayload(SECRET, body, Math.floor(Date.now() / 1000)),
    });
  }

  async function flag(key: string, enabled: boolean) {
    const id = uuidv7();
    await db
      .insert(schema.featureFlags)
      .values({ id, key, stage: '1', jurisdiction: STATE, enabled });
    flagIds.push(id);
    flags.invalidate();
  }

  const create = (posterId: string, stakeAmountMinor: number) =>
    challenges.createChallenge(posterId, {
      gameKey,
      formatKey,
      rules: '',
      // A slot of its own: a player cannot have two matches at the same time.
      startsAt: new Date(Date.now() + (2 + 2 * slot) * 3600_000).toISOString(),
      endsAt: new Date(Date.now() + (3 + 2 * slot++) * 3600_000).toISOString(),
      stakeAmountMinor,
      currency: CUR,
    });

  const event = (type: string, payload: Record<string, unknown>): OutboxEvent => ({
    id: uuidv7(),
    type,
    subjectId: String(payload.matchId ?? payload.challengeId),
    payload,
    createdAt: new Date(),
    processedAt: null,
  });

  const bal = (u: string, type: 'user_available' | 'user_held' | 'user_pending') =>
    ledger.balance({ type, owner: u }, CUR);

  /** Poster a stakes `stake`, b accepts; returns ids. */
  async function staked(a: string, b: string, stake: number) {
    const { id: challengeId } = await create(a, stake);
    const { matchId } = await challenges.acceptChallenge(challengeId, b);
    return { challengeId, matchId };
  }

  async function setHoldHours(hours: number) {
    await db
      .update(schema.feeRules)
      .set({ params: { feeBps: 500, payoutHoldHours: hours } })
      .where(eq(schema.feeRules.currency, CUR));
  }

  beforeAll(async () => {
    process.env.MOCK_PROVIDER_WEBHOOK_SECRET = SECRET;
    moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    await moduleRef.init();
    ledger = moduleRef.get(LedgerService);
    wallet = moduleRef.get(WalletService);
    payouts = moduleRef.get(PayoutsService);
    account = moduleRef.get(WalletAccountService);
    challenges = moduleRef.get(ChallengesService);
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
      params: { feeBps: 500, payoutHoldHours: 0 },
      active: true,
    });
    await db.insert(schema.stakeLimitRules).values({
      id: uuidv7(),
      scope: 'tier',
      key: 'tier1_phone_verified',
      currency: CUR,
      maxStakeMinor: 100_000,
    });
    await flag(`currency:${CUR}`, true);
    await flag('real_money_stakes', true);
  }, 60_000);

  afterAll(async () => {
    await retryOnDeadlock(async () => {
      const owned = userIds.length
        ? await db
            .select({ id: schema.challenges.id })
            .from(schema.challenges)
            .where(inArray(schema.challenges.posterId, userIds))
        : [];
      const cids = owned.map((c) => c.id);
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
        if (flagIds.length)
          await tx.delete(schema.featureFlags).where(inArray(schema.featureFlags.id, flagIds));
        if (mids.length) {
          await tx.delete(schema.disputes).where(inArray(schema.disputes.matchId, mids));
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
      if (userIds.length) {
        await db
          .delete(schema.pairingCounters)
          .where(
            or(
              inArray(schema.pairingCounters.userAId, userIds),
              inArray(schema.pairingCounters.userBId, userIds),
            ),
          );
        await db.delete(schema.notifications).where(inArray(schema.notifications.userId, userIds));
        await db.delete(schema.gameProfiles).where(inArray(schema.gameProfiles.userId, userIds));
        await db
          .delete(schema.consentRecords)
          .where(inArray(schema.consentRecords.userId, userIds));
        await db.delete(schema.users).where(inArray(schema.users.id, userIds));
      }
    });
    delete process.env.MOCK_PROVIDER_WEBHOOK_SECRET;
    await moduleRef?.close();
  }, 60_000);

  describe('holds inside create and accept', () => {
    it('create holds the poster stake at once; a stake above the balance is refused and leaves nothing', async () => {
      const a = await player('cr_a');
      await deposit(a, 10_000);
      const { id } = await create(a, 6_000);
      expect(await bal(a, 'user_available')).toBe(4_000);
      expect(await bal(a, 'user_held')).toBe(6_000);
      const [hold] = await db
        .select()
        .from(schema.ledgerHolds)
        .where(eq(schema.ledgerHolds.challengeId, id));
      expect(hold).toMatchObject({ userId: a, status: 'held', matchId: null });

      await expect(create(a, 6_000)).rejects.toMatchObject({
        status: 409,
        response: { code: 'insufficient_balance' },
      });
      const open = await db
        .select({ id: schema.challenges.id })
        .from(schema.challenges)
        .where(eq(schema.challenges.posterId, a));
      expect(open).toHaveLength(1); // the refused create rolled back with its hold
      expect(await bal(a, 'user_available')).toBe(4_000);
    });

    it('accept holds the acceptor stake in the same transaction; short balance → 409, challenge stays open', async () => {
      const a = await player('ac_a');
      const b = await player('ac_b');
      await deposit(a, 5_000);
      await deposit(b, 1_000);
      const { id } = await create(a, 5_000);
      await expect(challenges.acceptChallenge(id, b)).rejects.toMatchObject({
        status: 409,
        response: { code: 'insufficient_balance' },
      });
      const [c] = await db
        .select({ status: schema.challenges.status })
        .from(schema.challenges)
        .where(eq(schema.challenges.id, id));
      expect(c!.status).toBe('open');
      const ms = await db.select().from(schema.matches).where(eq(schema.matches.challengeId, id));
      expect(ms).toHaveLength(0);

      await deposit(b, 4_000);
      const { matchId } = await challenges.acceptChallenge(id, b);
      expect(await bal(b, 'user_held')).toBe(5_000);
      const holds = await db
        .select()
        .from(schema.ledgerHolds)
        .where(eq(schema.ledgerHolds.challengeId, id));
      expect(holds).toHaveLength(2);
      expect(holds.every((h) => h.matchId === matchId)).toBe(true);
      // The relay's later `challenge.accepted` is a no-op.
      await wallet.handle(event('challenge.accepted', { challengeId: id, acceptorId: b, matchId }));
      expect(await bal(a, 'user_held')).toBe(5_000);
      expect(await bal(b, 'user_held')).toBe(5_000);
    });

    it('parallel creates against a balance that covers 3 → exactly 3 succeed', async () => {
      const a = await player('par_a');
      await deposit(a, 3_000);
      const results = await Promise.allSettled(Array.from({ length: 5 }, () => create(a, 1_000)));
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(3);
      expect(await bal(a, 'user_available')).toBe(0);
      expect(await bal(a, 'user_held')).toBe(3_000);
    });
  });

  describe('refunds for challenges that close unaccepted', () => {
    it('cancel, closing decline and expiry each return the poster stake once', async () => {
      const a = await player('rf_a');
      const t = await player('rf_t');
      await deposit(a, 3_000);

      const c1 = await create(a, 1_000);
      await challenges.cancelChallenge(c1.id, a);
      const cancelled = event('challenge.cancelled', {
        challengeId: c1.id,
        cancelledBy: a,
        lateCancel: false,
        matchId: null,
      });
      await wallet.handle(cancelled);
      await wallet.handle(cancelled); // redelivery
      expect(await bal(a, 'user_available')).toBe(3_000);

      const c2 = await challenges.createChallenge(a, {
        gameKey,
        formatKey,
        rules: '',
        startsAt: new Date(Date.now() + 2 * 3600_000).toISOString(),
        endsAt: new Date(Date.now() + 3 * 3600_000).toISOString(),
        targetPlayerId: t,
        stakeAmountMinor: 1_000,
        currency: CUR,
      });
      await challenges.declineChallenge(c2.id, t);
      await wallet.handle(
        event('challenge.declined', { challengeId: c2.id, declinedBy: t, closed: true }),
      );
      expect(await bal(a, 'user_available')).toBe(3_000);

      const c3 = await create(a, 1_000);
      await wallet.handle(event('challenge.expired', { challengeId: c3.id }));
      expect(await bal(a, 'user_available')).toBe(3_000);
      expect(await bal(a, 'user_held')).toBe(0);
    });

    it('a late cancel is refunded by match.cancelled, not twice', async () => {
      const a = await player('lc_a');
      const b = await player('lc_b');
      await deposit(a, 2_000);
      await deposit(b, 2_000);
      const { challengeId, matchId } = await staked(a, b, 2_000);
      await challenges.cancelChallenge(challengeId, a);
      await wallet.handle(
        event('challenge.cancelled', { challengeId, cancelledBy: a, lateCancel: true, matchId }),
      );
      expect(await bal(a, 'user_held')).toBe(2_000); // not refunded by the challenge event
      await wallet.handle(event('match.cancelled', { matchId, challengeId, cancelledBy: a }));
      expect(await bal(a, 'user_available')).toBe(2_000);
      expect(await bal(b, 'user_available')).toBe(2_000);
    });
  });

  describe('winnings wait for the dispute window', () => {
    it('confirm → pending; the payout job makes it available once the window closes', async () => {
      await setHoldHours(1);
      try {
        const a = await player('pw_a');
        const b = await player('pw_b');
        await deposit(a, 10_000);
        await deposit(b, 10_000);
        const { matchId } = await staked(a, b, 10_000);
        const confirmed = event('match.confirmed', {
          matchId,
          winnerUserId: a,
          loserUserId: b,
          draw: false,
        });
        await wallet.handle(confirmed);
        await wallet.handle(confirmed);
        // Pot 20,000 at 500 bps → 19,000 pending, nothing available yet.
        expect(await bal(a, 'user_pending')).toBe(19_000);
        expect(await bal(a, 'user_available')).toBe(0);

        await payouts.releaseDue(new Date());
        expect(await bal(a, 'user_pending')).toBe(19_000); // window still open

        const later = new Date(Date.now() + 2 * 3600_000);
        await payouts.releaseDue(later);
        await payouts.releaseDue(later); // a second run pays nothing more
        expect(await bal(a, 'user_pending')).toBe(0);
        expect(await bal(a, 'user_available')).toBe(19_000);
        const [row] = await db
          .select()
          .from(schema.payoutReleases)
          .where(eq(schema.payoutReleases.matchId, matchId));
        expect(row).toMatchObject({ status: 'paid', amountMinor: 19_000 });
      } finally {
        await setHoldHours(0);
      }
    });

    it('an active dispute holds the payout until it is ruled', async () => {
      const a = await player('dw_a');
      const b = await player('dw_b');
      await deposit(a, 4_000);
      await deposit(b, 4_000);
      const { matchId } = await staked(a, b, 4_000);
      await wallet.handle(
        event('match.confirmed', { matchId, winnerUserId: b, loserUserId: a, draw: false }),
      );
      const disputeId = uuidv7();
      await db
        .insert(schema.disputes)
        .values({ id: disputeId, matchId, reason: 'test', status: 'open' });
      await payouts.releaseDue(new Date());
      expect(await bal(b, 'user_pending')).toBe(7_600);

      await db
        .update(schema.disputes)
        .set({ status: 'ruled' })
        .where(eq(schema.disputes.id, disputeId));
      await payouts.releaseDue(new Date());
      expect(await bal(b, 'user_available')).toBe(7_600);
    });

    it('an appeal that flips the result while winnings are pending moves them to the other player', async () => {
      const a = await player('ap_a');
      const b = await player('ap_b');
      await deposit(a, 1_000);
      await deposit(b, 1_000);
      const { matchId } = await staked(a, b, 1_000);
      const disputeId = uuidv7();
      await wallet.handle(ruledEvent(matchId, a, b, 1, a, 'apply', disputeId));
      expect(await bal(a, 'user_pending')).toBe(1_900);
      await wallet.handle(ruledEvent(matchId, a, b, 2, b, 'reverse_and_apply', disputeId));
      expect(await bal(a, 'user_pending')).toBe(0);
      expect(await bal(b, 'user_pending')).toBe(1_900);
      const rows = await db
        .select({ status: schema.payoutReleases.status, userId: schema.payoutReleases.userId })
        .from(schema.payoutReleases)
        .where(eq(schema.payoutReleases.matchId, matchId));
      expect(rows).toEqual(
        expect.arrayContaining([
          { status: 'cancelled', userId: a },
          { status: 'pending', userId: b },
        ]),
      );
    });

    it('a flip after payout takes the winnings back from available; if they are gone it stops', async () => {
      const a = await player('cb_a');
      const b = await player('cb_b');
      await deposit(a, 1_000);
      await deposit(b, 1_000);
      const { matchId } = await staked(a, b, 1_000);
      const disputeId = uuidv7();
      await wallet.handle(ruledEvent(matchId, a, b, 1, a, 'apply', disputeId));
      await payouts.releaseDue(new Date());
      expect(await bal(a, 'user_available')).toBe(1_900);

      // Spend part of it on a new stake: the clawback can no longer be covered.
      await create(a, 1_000);
      await expect(
        wallet.handle(ruledEvent(matchId, a, b, 2, b, 'reverse_and_apply', disputeId)),
      ).rejects.toThrow(/insufficient funds/i);
      expect(await bal(a, 'user_available')).toBe(900); // nothing half-applied

      await deposit(a, 1_000);
      await wallet.handle(ruledEvent(matchId, a, b, 2, b, 'reverse_and_apply', disputeId));
      expect(await bal(a, 'user_available')).toBe(0);
      expect(await bal(b, 'user_pending')).toBe(1_900);
    });
  });

  describe('wallet read API', () => {
    it('summary and history show balances, pending winnings and the postings, newest first', async () => {
      await setHoldHours(5);
      try {
        const a = await player('rd_a');
        const b = await player('rd_b');
        await deposit(a, 3_000);
        await deposit(b, 3_000);
        const { matchId } = await staked(a, b, 1_000);
        await wallet.handle(
          event('match.confirmed', { matchId, winnerUserId: a, loserUserId: b, draw: false }),
        );
        const s = await account.summary(a, CUR);
        expect(s).toMatchObject({
          currency: CUR,
          availableMinor: 2_000,
          heldMinor: 0,
          pendingMinor: 1_900,
          withdrawingMinor: 0,
        });
        expect(s.pendingPayouts).toHaveLength(1);
        expect(s.pendingPayouts[0]).toMatchObject({ matchId, amountMinor: 1_900 });

        const page1 = await account.history(a, CUR, { limit: 2 });
        expect(page1.items.map((i) => [i.kind, i.bucket, i.amountMinor])).toEqual([
          ['release', 'pending', 1_900],
          ['release', 'held', -1_000],
        ]);
        expect(page1.nextCursor).not.toBeNull();
        const page2 = await account.history(a, CUR, { limit: 10, cursor: page1.nextCursor! });
        expect(page2.items.map((i) => i.kind)).toEqual(['hold', 'hold', 'deposit']);
        expect(page2.nextCursor).toBeNull();
      } finally {
        await setHoldHours(0);
      }
    });

    it('the endpoints are hidden (404) while wallet_ui is off for the player state', async () => {
      const a = await player('fl_a');
      const ctl = moduleRef.get(WalletAccountController);
      const user = { sub: a } as Parameters<WalletAccountController['summary']>[0];
      // Migration 0030 turns the wallet on everywhere; a state row overrides the default.
      await flag('wallet_ui', false);
      await expect(ctl.summary(user, { currency: CUR })).rejects.toMatchObject({ status: 404 });
      await db
        .update(schema.featureFlags)
        .set({ enabled: true })
        .where(
          and(
            eq(schema.featureFlags.key, 'wallet_ui'),
            eq(schema.featureFlags.jurisdiction, STATE),
          ),
        );
      flags.invalidate();
      await expect(ctl.summary(user, { currency: CUR })).resolves.toMatchObject({
        availableMinor: 0,
      });
    });
  });

  it('the books still net to zero', async () => {
    const report = await ledger.checkInvariants();
    expect(report.issues).toEqual([]);
  });

  function ruledEvent(
    matchId: string,
    a: string,
    b: string,
    round: 1 | 2,
    winner: string,
    ratingAction: 'apply' | 'reverse_and_apply',
    disputeId: string,
  ) {
    return event('dispute.ruled', {
      disputeId,
      matchId,
      gameId,
      round,
      outcome: winner === a ? 'side0_win' : 'side1_win',
      previousOutcome: round === 2 ? (winner === a ? 'side1_win' : 'side0_win') : null,
      winnerUserId: winner,
      loserUserId: winner === a ? b : a,
      draw: false,
      void: false,
      participants: [a, b],
      ratingAction,
      final: round === 2,
      ruledAt: new Date().toISOString(),
      resolutionMs: 1000,
    });
  }
});
