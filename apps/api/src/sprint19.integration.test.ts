/**
 * Sprint 19 — deposits, bank accounts, withdrawals (ADR 0006 state machine) and the admin
 * money settings, on the mock provider. Needs Postgres and Redis.
 *
 * The outbox relay is off; services are called directly (the HTTP guards are covered by
 * their own suites). Isolation: a random X-range test currency and a test-only state.
 */
process.env.NOTIFICATIONS_JOBS_DISABLED = 'true';
process.env.OUTBOX_RELAY_DISABLED = 'true';
process.env.CHAT_JOBS_DISABLED = 'true';
process.env.LEDGER_JOBS_DISABLED = 'true';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Test, TestingModule } from '@nestjs/testing';
import { v7 as uuidv7 } from 'uuid';
import { and, eq, inArray, or, sql } from 'drizzle-orm';

import { AppModule } from './app.module';
import type { AuthedUser } from './auth/jwt-auth.guard';
import { ChallengesService } from './challenges/challenges.service';
import { db, schema } from './db/client';
import { LedgerService } from './ledger/ledger.service';
import { DepositsService } from './wallet/deposits.service';
import { FlagsService } from './wallet/flags.service';
import { ProviderRegistry } from './wallet/provider.registry';
import { mockProviderControls } from './wallet/mock-provider.adapter';
import { MoneyAdminService } from './wallet/money-admin.service';
import { WalletService } from './wallet/wallet.service';
import { signPayload } from './wallet/webhook-signature';
import { WithdrawalsService } from './wallet/withdrawals.service';
import { retryOnDeadlock } from './test-fixtures/retry';

const SECRET = 'sprint19-test-webhook-secret';

describe('Sprint 19 - deposits, withdrawals and money settings', () => {
  let moduleRef: TestingModule;
  let ledger: LedgerService;
  let wallet: WalletService;
  let deposits: DepositsService;
  let withdrawals: WithdrawalsService;
  let money: MoneyAdminService;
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
  let account = 1_000_000_000 + Math.floor(Math.random() * 1_000_000);
  let admin1: AuthedUser;
  let admin2: AuthedUser;

  async function user(
    name: string,
    opts: { tier?: 'tier1_phone_verified' | 'tier2_kyc'; role?: 'player' | 'admin' } = {},
  ) {
    const id = uuidv7();
    await db.insert(schema.users).values({
      id,
      phone: `+23495${(phone++).toString().padStart(8, '0')}`,
      displayName: `${name}_${id.slice(-6)}`,
      jurisdictionState: STATE,
      identityTier: opts.tier ?? 'tier2_kyc',
      verifiedName: 'Chidi Okafor',
      role: opts.role ?? 'player',
    });
    userIds.push(id);
    return id;
  }
  const asAdmin = (id: string): AuthedUser =>
    ({ sub: id, sid: uuidv7(), role: 'admin' }) as AuthedUser;

  async function webhook(type: string, data: Record<string, unknown>, id = uuidv7()) {
    const body = JSON.stringify({ id, type, data });
    return wallet.receiveWebhook('mock', body, {
      'raise-signature': signPayload(SECRET, body, Math.floor(Date.now() / 1000)),
    });
  }
  const deposit = (userId: string, amountMinor: number) =>
    webhook('deposit.succeeded', { userId, currency: CUR, amountMinor });

  /** A saved bank account, past its cooling-off period, whose name matches the player. */
  async function bankAccount(userId: string, name = 'OKAFOR CHIDI EMEKA') {
    const accountNumber = String(account++);
    mockProviderControls.setAccountName('058', accountNumber, name);
    const d = await withdrawals.addDestination(userId, { bankCode: '058', accountNumber });
    await db
      .update(schema.payoutDestinations)
      .set({ usableAfter: new Date(Date.now() - 1000) })
      .where(eq(schema.payoutDestinations.id, d.id));
    return d;
  }

  const bal = (u: string, type: 'user_available' | 'user_withdrawing') =>
    ledger.balance({ type, owner: u }, CUR);
  const withdraw = (userId: string, destinationId: string, amountMinor: number, key = uuidv7()) =>
    withdrawals.request(userId, { destinationId, amountMinor, currency: CUR, idempotencyKey: key });

  beforeAll(async () => {
    process.env.MOCK_PROVIDER_WEBHOOK_SECRET = SECRET;
    moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    await moduleRef.init();
    ledger = moduleRef.get(LedgerService);
    wallet = moduleRef.get(WalletService);
    deposits = moduleRef.get(DepositsService);
    withdrawals = moduleRef.get(WithdrawalsService);
    money = moduleRef.get(MoneyAdminService);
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
    admin1 = asAdmin(await user('adm1', { role: 'admin' }));
    admin2 = asAdmin(await user('adm2', { role: 'admin' }));
    await money.setWithdrawalLimit(admin1, {
      scope: 'default',
      key: 'default',
      currency: CUR,
      minMinor: 1_000,
      maxPerRequestMinor: 100_000,
      dailyMaxMinor: 150_000,
      monthlyMaxMinor: 1_000_000,
      reviewThresholdMinor: 50_000,
      secondApproverThresholdMinor: 90_000,
      destinationCooldownHours: 24,
    });
    for (const [key, enabled] of [
      [`currency:${CUR}`, true],
      ['real_money_stakes', true],
    ] as const) {
      const id = uuidv7();
      await db
        .insert(schema.featureFlags)
        .values({ id, key, stage: '1', jurisdiction: STATE, enabled });
      flagIds.push(id);
    }
    flags.invalidate();
  }, 60_000);

  afterAll(async () => {
    await retryOnDeadlock(async () => {
      const ws = userIds.length
        ? (
            await db
              .select({ id: schema.withdrawals.id })
              .from(schema.withdrawals)
              .where(inArray(schema.withdrawals.userId, userIds))
          ).map((w) => w.id)
        : [];
      await db.transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL raise.allow_purge = 'on'`);
        if (ws.length) {
          await tx.delete(schema.withdrawals).where(inArray(schema.withdrawals.id, ws));
          await tx.delete(schema.auditLog).where(inArray(schema.auditLog.objectId, ws));
          await tx.delete(schema.outboxEvents).where(inArray(schema.outboxEvents.subjectId, ws));
        }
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
          .where(
            or(
              sql`${schema.providerWebhookEvents.payload}->'data'->>'currency' = ${CUR}`,
              ws.length
                ? inArray(sql`${schema.providerWebhookEvents.payload}->'data'->>'withdrawalId'`, ws)
                : undefined,
              sql`${schema.providerWebhookEvents.payload}->'data'->>'channelReference' LIKE 'unknown-%'`,
            ),
          );
        await tx
          .delete(schema.withdrawalLimitRules)
          .where(eq(schema.withdrawalLimitRules.currency, CUR));
        await tx.delete(schema.feeRules).where(eq(schema.feeRules.currency, CUR));
        await tx.delete(schema.stakeLimitRules).where(eq(schema.stakeLimitRules.currency, CUR));
        if (flagIds.length)
          await tx.delete(schema.featureFlags).where(inArray(schema.featureFlags.id, flagIds));
      });
      if (userIds.length) {
        await db.delete(schema.outboxEvents).where(inArray(schema.outboxEvents.subjectId, userIds));
        await db.delete(schema.auditLog).where(inArray(schema.auditLog.actorId, userIds));
        await db
          .delete(schema.payoutDestinations)
          .where(inArray(schema.payoutDestinations.userId, userIds));
        await db
          .delete(schema.depositChannels)
          .where(inArray(schema.depositChannels.userId, userIds));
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

  describe('deposits', () => {
    it('an admin simulates a deposit in test mode through the real callback path', async () => {
      const u = await user('dep_sim');
      const input = { userId: u, amountMinor: 2_500, currency: CUR };
      // Players cannot, and a player with no deposit account yet is refused with a reason.
      await expect(
        wallet.simulateDeposit({ sub: u, sid: uuidv7(), role: 'player' } as AuthedUser, input),
      ).rejects.toMatchObject({ status: 403 });
      await expect(wallet.simulateDeposit(admin1, input)).rejects.toMatchObject({
        status: 409,
        response: { code: 'no_deposit_account' },
      });

      await deposits.channel(u, CUR);
      const first = await wallet.simulateDeposit(admin1, input);
      const second = await wallet.simulateDeposit(admin1, input);
      expect(first).toMatchObject({ status: 'applied', provider: 'mock' });
      expect(second.status).toBe('applied');
      expect(await bal(u, 'user_available')).toBe(5_000);

      const [audit] = await db
        .select({ actorId: schema.auditLog.actorId })
        .from(schema.auditLog)
        .where(
          and(
            eq(schema.auditLog.action, 'wallet.deposit_simulated'),
            eq(schema.auditLog.objectId, u),
          ),
        );
      expect(audit?.actorId).toBe(admin1.sub);
    });

    it('a live provider refuses to simulate a deposit', async () => {
      const registry = moduleRef.get(ProviderRegistry);
      const real = await registry.resolve(null);
      const live = Object.create(real, { testMode: { value: false } }) as typeof real;
      const u = await user('dep_sim_live');
      await deposits.channel(u, CUR);
      const spy = vi.spyOn(registry, 'resolve').mockResolvedValue(live);
      try {
        await expect(
          wallet.simulateDeposit(admin1, { userId: u, amountMinor: 1_000, currency: CUR }),
        ).rejects.toMatchObject({ status: 409, response: { code: 'not_test_mode' } });
        expect(await bal(u, 'user_available')).toBe(0);
      } finally {
        spy.mockRestore();
      }
    });

    it('a live provider needs the BVN or NIN on file before it reserves an account', async () => {
      const registry = moduleRef.get(ProviderRegistry);
      const real = await registry.resolve(null);
      // The same provider, but answering as live rather than test mode.
      const live = Object.create(real, { testMode: { value: false } }) as typeof real;
      const spy = vi.spyOn(registry, 'resolve').mockResolvedValue(live);
      try {
        const u = await user('dep_noid');
        await expect(deposits.channel(u, CUR)).rejects.toMatchObject({
          status: 403,
          response: { code: 'kyc_id_required' },
        });
        const rows = await db
          .select({ id: schema.depositChannels.id })
          .from(schema.depositChannels)
          .where(eq(schema.depositChannels.userId, u));
        expect(rows).toHaveLength(0);
      } finally {
        spy.mockRestore();
      }
    });

    it('a verified player gets one deposit account; deposits to it credit the player', async () => {
      const unverified = await user('dep_u', { tier: 'tier1_phone_verified' });
      await expect(deposits.channel(unverified, CUR)).rejects.toMatchObject({
        status: 403,
        response: { code: 'kyc_required' },
      });

      const u = await user('dep_v');
      const c1 = await deposits.channel(u, CUR);
      const c2 = await deposits.channel(u, CUR);
      expect(c2).toEqual(c1);
      expect(c1.accountNumber).toMatch(/^\d{10}$/);
      expect(c1.accountName).toBe('Chidi Okafor');

      const [row] = await db
        .select({ reference: schema.depositChannels.reference })
        .from(schema.depositChannels)
        .where(eq(schema.depositChannels.userId, u));
      const r = await webhook('deposit.succeeded', {
        channelReference: row!.reference,
        currency: CUR,
        amountMinor: 7_500,
      });
      expect(r.status).toBe('applied');
      expect(await bal(u, 'user_available')).toBe(7_500);
      const [evt] = await db
        .select()
        .from(schema.outboxEvents)
        .where(
          and(
            eq(schema.outboxEvents.subjectId, u),
            eq(schema.outboxEvents.type, 'wallet.deposit_received'),
          ),
        );
      expect(evt?.payload).toMatchObject({ userId: u, amountMinor: 7_500 });
    });

    it('a deposit for an unknown account is stored as failed, not credited or refused', async () => {
      const r = await webhook('deposit.succeeded', {
        channelReference: `unknown-${uuidv7()}`,
        currency: CUR,
        amountMinor: 100,
      });
      expect(r.status).toBe('failed: unmatched deposit');
    });
  });

  describe('bank accounts', () => {
    it('name enquiry decides the match; a new account waits out its cooling-off period', async () => {
      const u = await user('ba');
      mockProviderControls.setAccountName('058', '0123456789', 'OKAFOR CHIDI');
      const d = await withdrawals.addDestination(u, {
        bankCode: '058',
        accountNumber: '0123456789',
      });
      expect(d).toMatchObject({
        accountLast4: '6789',
        accountName: 'OKAFOR CHIDI',
        nameMatch: 'match',
      });
      expect(new Date(d.usableAfter).getTime()).toBeGreaterThan(Date.now() + 23 * 3_600_000);
      // The same account again returns the saved one; the number is never stored in clear.
      const again = await withdrawals.addDestination(u, {
        bankCode: '058',
        accountNumber: '0123456789',
      });
      expect(again.id).toBe(d.id);
      const [raw] = await db
        .select({ enc: schema.payoutDestinations.accountNumberEnc })
        .from(schema.payoutDestinations)
        .where(eq(schema.payoutDestinations.id, d.id));
      expect(raw!.enc).not.toContain('0123456789');

      await deposit(u, 10_000);
      await expect(withdraw(u, d.id, 5_000)).rejects.toMatchObject({
        status: 403,
        response: { code: 'destination_cooling' },
      });
    });
  });

  describe('withdrawals', () => {
    it('a small, clean withdrawal is sent at once and settles on the provider callback', async () => {
      const u = await user('w_ok');
      await deposit(u, 20_000);
      const d = await bankAccount(u);
      const key = uuidv7();
      const w = await withdraw(u, d.id, 8_000, key);
      expect(w.status).toBe('processing');
      expect(await bal(u, 'user_available')).toBe(12_000);
      expect(await bal(u, 'user_withdrawing')).toBe(8_000);
      // A retried request with the same key is the same withdrawal.
      expect((await withdraw(u, d.id, 8_000, key)).id).toBe(w.id);

      const eventId = uuidv7();
      expect((await webhook('withdrawal.paid', { withdrawalId: w.id }, eventId)).status).toBe(
        'applied',
      );
      expect((await webhook('withdrawal.paid', { withdrawalId: w.id }, eventId)).status).toBe(
        'duplicate',
      );
      // A second, different "paid" event for the same withdrawal posts nothing.
      expect((await webhook('withdrawal.paid', { withdrawalId: w.id })).status).toBe('recorded');
      expect(await bal(u, 'user_withdrawing')).toBe(0);
      const [row] = await db
        .select()
        .from(schema.withdrawals)
        .where(eq(schema.withdrawals.id, w.id));
      expect(row).toMatchObject({ status: 'paid', attempts: 1 });
      expect(row!.paidAt).not.toBeNull();
      const statuses = await db
        .select({ p: schema.outboxEvents.payload })
        .from(schema.outboxEvents)
        .where(
          and(
            eq(schema.outboxEvents.subjectId, w.id),
            eq(schema.outboxEvents.type, 'withdrawal.updated'),
          ),
        );
      expect(statuses.map((s) => (s.p as { status: string }).status).sort()).toEqual([
        'approved',
        'paid',
        'processing',
      ]);
    });

    it('refuses without KYC, past a limit, or beyond the balance, and moves no money', async () => {
      const low = await user('w_low', { tier: 'tier1_phone_verified' });
      const dl = await bankAccount(low);
      await deposit(low, 10_000);
      await expect(withdraw(low, dl.id, 5_000)).rejects.toMatchObject({
        response: { code: 'kyc_required' },
      });

      const u = await user('w_lim');
      await deposit(u, 300_000);
      const d = await bankAccount(u);
      await expect(withdraw(u, d.id, 500)).rejects.toMatchObject({
        response: { code: 'below_minimum' },
      });
      await withdraw(u, d.id, 49_000);
      await withdraw(u, d.id, 49_000);
      await withdraw(u, d.id, 49_000);
      await expect(withdraw(u, d.id, 5_000)).rejects.toMatchObject({
        response: { code: 'daily_limit' },
      });

      const poor = await user('w_poor');
      await deposit(poor, 2_000);
      const dp = await bankAccount(poor);
      await expect(withdraw(poor, dp.id, 3_000)).rejects.toMatchObject({
        status: 409,
        response: { code: 'insufficient_balance' },
      });
      expect(await bal(poor, 'user_available')).toBe(2_000);
      const none = await db
        .select()
        .from(schema.withdrawals)
        .where(eq(schema.withdrawals.userId, poor));
      expect(none).toHaveLength(0);
    });

    it('parallel requests cannot pass the daily limit together', async () => {
      const u = await user('w_par');
      await deposit(u, 400_000);
      const d = await bankAccount(u);
      const results = await Promise.allSettled(
        Array.from({ length: 5 }, () => withdraw(u, d.id, 40_000)),
      );
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(3); // 120k ≤ 150k
    });

    it('a large or flagged withdrawal waits for review; a moderator can reject it', async () => {
      const u = await user('w_rev');
      await deposit(u, 100_000);
      const flagged = await bankAccount(u, 'SOMEONE ELSE ENTIRELY');
      const w = await withdraw(u, flagged.id, 10_000);
      expect(w.status).toBe('review');
      const detail = await withdrawals.detail(admin1, w.id);
      expect(detail.reviewReasons.map((r) => r.code)).toEqual(['name_mismatch']);
      expect(detail.bankAccount.nameMatch).toBe('mismatch');

      await expect(withdrawals.reject(asAdmin(u), w.id, 'not me')).rejects.toMatchObject({
        status: 403,
      });
      const rejected = await withdrawals.reject(admin1, w.id, 'Name does not match');
      expect(rejected.status).toBe('rejected');
      expect(await bal(u, 'user_available')).toBe(100_000);
      expect(await bal(u, 'user_withdrawing')).toBe(0);
      await expect(withdrawals.approve(admin1, w.id)).rejects.toMatchObject({ status: 409 });
    });

    it('above the high threshold two different admins must approve', async () => {
      const u = await user('w_two');
      await deposit(u, 200_000);
      const d = await bankAccount(u);
      const w = await withdraw(u, d.id, 95_000);
      expect(w.status).toBe('review');

      expect((await withdrawals.approve(admin1, w.id, 'checked ID')).status).toBe('review');
      await expect(withdrawals.approve(admin1, w.id)).rejects.toMatchObject({ status: 403 });
      expect((await withdrawals.approve(admin2, w.id)).status).toBe('processing');
      const [row] = await db
        .select()
        .from(schema.withdrawals)
        .where(eq(schema.withdrawals.id, w.id));
      expect(row).toMatchObject({ approvedById: admin1.sub, secondApprovedById: admin2.sub });
    });

    it('a failed transfer can be retried, or given up with the money returned', async () => {
      const u = await user('w_fail');
      await deposit(u, 30_000);
      const d = await bankAccount(u);

      mockProviderControls.failNextDisburse('bank offline');
      const w1 = await withdraw(u, d.id, 10_000);
      expect(w1).toMatchObject({ status: 'failed', failureReason: 'bank offline' });
      const retried = await withdrawals.retry(admin1, w1.id);
      expect(retried.status).toBe('processing');
      const [r1] = await db
        .select()
        .from(schema.withdrawals)
        .where(eq(schema.withdrawals.id, w1.id));
      expect(r1!.attempts).toBe(2);

      const w2 = await withdraw(u, d.id, 10_000);
      await webhook('withdrawal.failed', { withdrawalId: w2.id, reason: 'account closed' });
      const given = await withdrawals.giveUp(admin1, w2.id, 'Account closed at the bank');
      expect(given.status).toBe('reversed');
      // 30,000 − w1 (in flight) − w2 + w2 returned.
      expect(await bal(u, 'user_available')).toBe(20_000);
      expect(await bal(u, 'user_withdrawing')).toBe(10_000);
    });

    it('give-up asks the provider first: in progress is refused, paid is booked as paid', async () => {
      const u = await user('w_giveup_check');
      await deposit(u, 30_000);
      const d = await bankAccount(u);

      // Marked failed here, but the provider still shows the transfer in progress.
      const w1 = await withdraw(u, d.id, 10_000);
      await webhook('withdrawal.failed', { withdrawalId: w1.id, reason: 'timeout' });
      mockProviderControls.setTransferStatus(w1.id, {
        status: 'processing',
        providerReference: `mock-${w1.id}`,
      });
      await expect(withdrawals.giveUp(admin1, w1.id, 'give up')).rejects.toMatchObject({
        status: 409,
      });
      expect(await bal(u, 'user_withdrawing')).toBe(10_000);

      // Marked failed here, but the provider actually paid it: booked as paid, not returned.
      const w2 = await withdraw(u, d.id, 10_000);
      await webhook('withdrawal.failed', { withdrawalId: w2.id, reason: 'timeout' });
      mockProviderControls.setTransferStatus(w2.id, {
        status: 'paid',
        providerReference: `mock-${w2.id}`,
      });
      const given = await withdrawals.giveUp(admin1, w2.id, 'give up');
      expect(given.status).toBe('paid');
      expect(await bal(u, 'user_available')).toBe(10_000);
      expect(await bal(u, 'user_withdrawing')).toBe(10_000); // only w1 left in flight
    });

    it('a bank account with a withdrawal in flight cannot be removed', async () => {
      const u = await user('w_rm');
      await deposit(u, 10_000);
      const d = await bankAccount(u);
      const w = await withdraw(u, d.id, 5_000);
      await expect(withdrawals.removeDestination(u, d.id)).rejects.toMatchObject({ status: 409 });
      await webhook('withdrawal.paid', { withdrawalId: w.id });
      await withdrawals.removeDestination(u, d.id);
      expect(await withdrawals.listDestinations(u)).toEqual([]);
    });
  });

  describe('money settings', () => {
    it('staked play needs an active fee schedule; placeholders cannot be activated', async () => {
      const p = await user('fee_p');
      await db
        .insert(schema.gameProfiles)
        .values({ id: uuidv7(), userId: p, gameId, inGameId: `fee_${p.slice(-6)}` });
      await db
        .insert(schema.consentRecords)
        .values({ id: uuidv7(), userId: p, termsType: 'terms', termsVersion: '1.0' });
      await money.setStakeLimit(admin1, {
        scope: 'tier',
        key: 'tier2_kyc',
        currency: CUR,
        maxStakeMinor: 50_000,
      });
      await deposit(p, 10_000);
      const stake = () =>
        challenges.createChallenge(p, {
          gameKey,
          formatKey,
          rules: '',
          startsAt: new Date(Date.now() + 2 * 3600_000).toISOString(),
          endsAt: new Date(Date.now() + 3 * 3600_000).toISOString(),
          stakeAmountMinor: 1_000,
          currency: CUR,
        });
      await expect(stake()).rejects.toMatchObject({ response: { code: 'fees_not_set' } });

      await db.insert(schema.feeRules).values({
        id: uuidv7(),
        version: 1,
        currency: CUR,
        params: { feeBps: null, status: 'owner_decision_pending' },
        active: false,
      });
      const [placeholder] = await db
        .select()
        .from(schema.feeRules)
        .where(eq(schema.feeRules.currency, CUR));
      await expect(money.activateFeeSchedule(admin1, placeholder!.id)).rejects.toMatchObject({
        status: 409,
      });

      await expect(
        money.createFeeSchedule({ sub: p, sid: uuidv7(), role: 'player' } as AuthedUser, {
          currency: CUR,
          feeBps: 500,
          payoutHoldHours: 48,
          stakeBands: [],
        }),
      ).rejects.toMatchObject({ status: 403 });
      await expect(
        money.createFeeSchedule(admin1, {
          currency: CUR,
          feeBps: 500,
          payoutHoldHours: 48,
          stakeBands: [
            { label: 'Low', minMinor: 100, maxMinor: 1_000 },
            { label: 'Mid', minMinor: 1_000, maxMinor: 5_000 },
          ],
        }),
      ).rejects.toMatchObject({ status: 409 }); // overlapping bands
      const v2 = await money.createFeeSchedule(admin1, {
        currency: CUR,
        feeBps: 500,
        payoutHoldHours: 48,
        stakeBands: [{ label: 'Low', minMinor: 100, maxMinor: 1_000 }],
      });
      expect(v2.version).toBe(2);
      await money.activateFeeSchedule(admin1, v2.id);

      const { id } = await stake();
      const [c] = await db.select().from(schema.challenges).where(eq(schema.challenges.id, id));
      expect(c!.feeScheduleVersion).toBe(2);
      await challenges.cancelChallenge(id, p);
      await db.delete(schema.challenges).where(eq(schema.challenges.id, id));
      await db.delete(schema.outboxEvents).where(eq(schema.outboxEvents.subjectId, id));
    });

    it('a new limit version replaces the active one and is audited', async () => {
      const second = await money.setWithdrawalLimit(admin2, {
        scope: 'default',
        key: 'default',
        currency: CUR,
        minMinor: 1_000,
        maxPerRequestMinor: 100_000,
        dailyMaxMinor: 150_000,
        monthlyMaxMinor: 1_000_000,
        reviewThresholdMinor: 50_000,
        secondApproverThresholdMinor: 90_000,
        destinationCooldownHours: 12,
      });
      expect(second.version).toBe(2);
      const active = (await money.listWithdrawalLimits(admin1)).filter((r) => r.currency === CUR);
      expect(active).toHaveLength(1);
      expect(active[0]!.destinationCooldownHours).toBe(12);
      const [log] = await db
        .select()
        .from(schema.auditLog)
        .where(
          and(
            eq(schema.auditLog.objectId, second.id),
            eq(schema.auditLog.action, 'withdrawal_limit.set'),
          ),
        );
      expect(log?.actorId).toBe(admin2.sub);
    });
  });

  it('the books still net to zero', async () => {
    expect((await ledger.checkInvariants()).issues).toEqual([]);
  });
});
