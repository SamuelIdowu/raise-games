/**
 * Sprint 20 — identity checks (KYC) and responsible gaming, on the mock providers.
 * Needs Postgres and Redis. Relay off; services and controllers called directly.
 */
process.env.NOTIFICATIONS_JOBS_DISABLED = 'true';
process.env.OUTBOX_RELAY_DISABLED = 'true';
process.env.CHAT_JOBS_DISABLED = 'true';
process.env.LEDGER_JOBS_DISABLED = 'true';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Test, TestingModule } from '@nestjs/testing';
import { v7 as uuidv7 } from 'uuid';
import { and, eq, inArray, sql } from 'drizzle-orm';

import { AppModule } from './app.module';
import type { AuthedUser } from './auth/jwt-auth.guard';
import { db, schema } from './db/client';
import { KycController } from './kyc/kyc.controller';
import { KycService } from './kyc/kyc.service';
import { LedgerService } from './ledger/ledger.service';
import { DepositsService } from './wallet/deposits.service';
import { FlagsService } from './wallet/flags.service';
import { mockProviderControls } from './wallet/mock-provider.adapter';
import { LimitsController } from './wallet/wallet.controller';
import { WalletService } from './wallet/wallet.service';
import { signPayload } from './wallet/webhook-signature';
import { WithdrawalsService } from './wallet/withdrawals.service';
import { retryOnDeadlock } from './test-fixtures/retry';

const SECRET = 'sprint20-test-webhook-secret';

describe('Sprint 20 - KYC and responsible gaming', () => {
  let moduleRef: TestingModule;
  let kyc: KycService;
  let wallet: WalletService;
  let ledger: LedgerService;
  let deposits: DepositsService;
  let withdrawals: WithdrawalsService;
  let limits: LimitsController;
  let flags: FlagsService;
  const L = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const CUR = `X${L[Math.floor(Math.random() * 26)]}${L[Math.floor(Math.random() * 26)]}`;
  const STATE = `TestState-${uuidv7().slice(-6)}`;
  const userIds: string[] = [];
  const flagIds: string[] = [];
  let phone = Math.floor(Math.random() * 1_000_000);

  async function user(
    name: string,
    tier: 'tier1_phone_verified' | 'tier2_kyc' = 'tier1_phone_verified',
  ) {
    const id = uuidv7();
    await db.insert(schema.users).values({
      id,
      phone: `+23496${(phone++).toString().padStart(8, '0')}`,
      displayName: `${name}_${id.slice(-6)}`,
      jurisdictionState: STATE,
      identityTier: tier,
    });
    userIds.push(id);
    return id;
  }
  const me = (id: string) => ({ sub: id, sid: uuidv7(), role: 'player' }) as AuthedUser;
  const sign = (body: string) => ({
    'raise-signature': signPayload(SECRET, body, Math.floor(Date.now() / 1000)),
  });

  async function kycCallback(data: Record<string, unknown>, id = uuidv7()) {
    const body = JSON.stringify({ id, type: 'kyc.completed', data });
    return kyc.receiveCallback('mock', body, sign(body));
  }
  async function deposit(userId: string, amountMinor: number) {
    const body = JSON.stringify({
      id: uuidv7(),
      type: 'deposit.succeeded',
      data: { userId, currency: CUR, amountMinor },
    });
    return wallet.receiveWebhook('mock', body, sign(body));
  }
  async function flag(key: string) {
    const id = uuidv7();
    await db
      .insert(schema.featureFlags)
      .values({ id, key, stage: '1', jurisdiction: STATE, enabled: true });
    flagIds.push(id);
    flags.invalidate();
  }
  async function referenceOf(userId: string) {
    const [s] = await db
      .select({ reference: schema.kycSessions.reference })
      .from(schema.kycSessions)
      .where(eq(schema.kycSessions.userId, userId));
    return s!.reference;
  }

  beforeAll(async () => {
    process.env.MOCK_PROVIDER_WEBHOOK_SECRET = SECRET;
    moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    await moduleRef.init();
    kyc = moduleRef.get(KycService);
    wallet = moduleRef.get(WalletService);
    ledger = moduleRef.get(LedgerService);
    deposits = moduleRef.get(DepositsService);
    withdrawals = moduleRef.get(WithdrawalsService);
    limits = moduleRef.get(LimitsController);
    flags = moduleRef.get(FlagsService);
    await db.insert(schema.stakeLimitRules).values([
      {
        id: uuidv7(),
        scope: 'tier',
        key: 'tier1_phone_verified',
        currency: CUR,
        maxStakeMinor: 100_000,
      },
      { id: uuidv7(), scope: 'tier', key: 'tier2_kyc', currency: CUR, maxStakeMinor: 1_000_000 },
    ]);
    await flag(`currency:${CUR}`);
    await flag('real_money_stakes');
  }, 60_000);

  afterAll(async () => {
    await retryOnDeadlock(async () => {
      await db.transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL raise.allow_purge = 'on'`);
        await tx.execute(sql`
          DELETE FROM ledger_entries WHERE transaction_id IN
            (SELECT id FROM ledger_transactions WHERE currency = ${CUR})`);
        await tx
          .delete(schema.ledgerTransactions)
          .where(eq(schema.ledgerTransactions.currency, CUR));
        await tx.delete(schema.ledgerAccounts).where(eq(schema.ledgerAccounts.currency, CUR));
        await tx
          .delete(schema.providerWebhookEvents)
          .where(sql`${schema.providerWebhookEvents.payload}->'data'->>'currency' = ${CUR}`);
        await tx.delete(schema.stakeLimitRules).where(eq(schema.stakeLimitRules.currency, CUR));
        if (flagIds.length)
          await tx.delete(schema.featureFlags).where(inArray(schema.featureFlags.id, flagIds));
      });
      await db
        .delete(schema.providerWebhookEvents)
        .where(
          and(
            eq(schema.providerWebhookEvents.provider, 'kyc:mock'),
            inArray(
              sql`${schema.providerWebhookEvents.payload}->'data'->>'reference'`,
              db
                .select({ r: schema.kycSessions.reference })
                .from(schema.kycSessions)
                .where(inArray(schema.kycSessions.userId, userIds)),
            ),
          ),
        );
      await db
        .delete(schema.providerWebhookEvents)
        .where(sql`${schema.providerWebhookEvents.payload}->'data'->>'reference' LIKE 'nope-%'`);
      if (userIds.length) {
        await db.delete(schema.outboxEvents).where(inArray(schema.outboxEvents.subjectId, userIds));
        await db.delete(schema.auditLog).where(inArray(schema.auditLog.objectId, userIds));
        await db.delete(schema.auditLog).where(inArray(schema.auditLog.actorId, userIds));
        await db.delete(schema.kycSessions).where(inArray(schema.kycSessions.userId, userIds));
        await db
          .delete(schema.payoutDestinations)
          .where(inArray(schema.payoutDestinations.userId, userIds));
        await db
          .delete(schema.depositChannels)
          .where(inArray(schema.depositChannels.userId, userIds));
        await db.delete(schema.limitSettings).where(inArray(schema.limitSettings.userId, userIds));
        await db.delete(schema.users).where(inArray(schema.users.id, userIds));
      }
    });
    delete process.env.MOCK_PROVIDER_WEBHOOK_SECRET;
    await moduleRef?.close();
  }, 60_000);

  describe('identity checks', () => {
    it('are hidden while wallet_ui is off for the player state', async () => {
      const u = await user('k_flag');
      const ctl = moduleRef.get(KycController);
      // Migration 0030 turns the wallet on everywhere; a state row overrides the default.
      const id = uuidv7();
      await db
        .insert(schema.featureFlags)
        .values({ id, key: 'wallet_ui', stage: '1', jurisdiction: STATE, enabled: false });
      flags.invalidate();
      try {
        await expect(ctl.status(me(u))).rejects.toMatchObject({ status: 404 });
      } finally {
        await db.delete(schema.featureFlags).where(eq(schema.featureFlags.id, id));
        flags.invalidate();
      }
    });

    it('start → signed callback raises the tier, records the name and re-checks bank names', async () => {
      const u = await user('k_ok');
      // A bank account saved before KYC has nothing to compare with.
      mockProviderControls.setAccountName('058', '0987654321', 'OKAFOR CHIDI');
      const dest = await withdrawals.addDestination(u, {
        bankCode: '058',
        accountNumber: '0987654321',
      });
      expect(dest.nameMatch).toBe('unknown');

      const started = await kyc.start(u, 'tier2');
      expect(started).toMatchObject({
        kycStatus: 'pending',
        session: { level: 'tier2', status: 'started' },
      });
      await kyc.start(u, 'tier2'); // a second tap reuses the open check
      const sessions = await db
        .select()
        .from(schema.kycSessions)
        .where(eq(schema.kycSessions.userId, u));
      expect(sessions).toHaveLength(1);

      const eventId = uuidv7();
      const data = {
        reference: await referenceOf(u),
        outcome: 'verified',
        ageVerified: true,
        verifiedName: 'Chidi Okafor',
      };
      expect(await kycCallback(data, eventId)).toEqual({ status: 'recorded' });
      expect(await kycCallback(data, eventId)).toEqual({ status: 'duplicate' });
      expect(await kycCallback(data)).toEqual({ status: 'recorded' }); // already decided

      expect(await kyc.status(u)).toMatchObject({
        identityTier: 'tier2_kyc',
        kycStatus: 'verified',
        ageVerificationStatus: 'verified',
        verifiedName: 'Chidi Okafor',
        session: { status: 'verified' },
      });
      expect((await withdrawals.listDestinations(u))[0]!.nameMatch).toBe('match');
      const [evt] = await db
        .select()
        .from(schema.outboxEvents)
        .where(
          and(eq(schema.outboxEvents.subjectId, u), eq(schema.outboxEvents.type, 'kyc.result')),
        );
      expect(evt?.payload).toMatchObject({ outcome: 'verified', tier: 'tier2_kyc' });
      // Stake caps follow the tier: 500,000 is above tier1's cap but inside tier2's.
      expect(await wallet.checkStake(u, 500_000, CUR)).toMatchObject({ ok: true });
    });

    it('a failed age check never raises the tier and blocks further checks', async () => {
      const u = await user('k_age');
      await kyc.start(u, 'tier2');
      await kycCallback({
        reference: await referenceOf(u),
        outcome: 'verified',
        ageVerified: false,
        verifiedName: 'Young Player',
      });
      expect(await kyc.status(u)).toMatchObject({
        identityTier: 'tier1_phone_verified',
        kycStatus: 'rejected',
        ageVerificationStatus: 'rejected',
        verifiedName: null,
        session: { status: 'rejected' },
      });
      await expect(kyc.start(u, 'tier2')).rejects.toMatchObject({
        status: 403,
        response: { code: 'age_rejected' },
      });
    });

    it('refuses forged callbacks and stores unknown sessions as failed', async () => {
      const body = JSON.stringify({
        id: uuidv7(),
        type: 'kyc.completed',
        data: { reference: 'x', outcome: 'verified', ageVerified: true },
      });
      await expect(
        kyc.receiveCallback('mock', body, { 'raise-signature': 't=1,v1=' + '0'.repeat(64) }),
      ).rejects.toMatchObject({ status: 401 });
      await expect(kyc.receiveCallback('other', body, sign(body))).rejects.toMatchObject({
        status: 404,
      });
      expect(
        await kycCallback({
          reference: `nope-${uuidv7()}`,
          outcome: 'verified',
          ageVerified: true,
        }),
      ).toEqual({ status: 'failed: unknown session' });
    });
  });

  describe('responsible gaming', () => {
    it('limits endpoints are hidden until responsible_gaming_settings is on', async () => {
      const u = await user('rg_flag');
      await expect(limits.get(me(u), { currency: CUR })).rejects.toMatchObject({ status: 404 });
      await flag('responsible_gaming_settings');
      await expect(limits.get(me(u), { currency: CUR })).resolves.toMatchObject({
        limits: { daily: null },
        deposit: { limits: { daily: null } },
      });
    });

    it('a stake limit counts what was staked today; loosening it waits 24 hours', async () => {
      const u = await user('rg_stake', 'tier2_kyc');
      await limits.update(me(u), { limits: { daily: 10_000 } });
      // 8,000 already staked today (a held stake counts, a refunded one does not).
      await db.insert(schema.ledgerHolds).values([
        {
          id: uuidv7(),
          challengeId: await challengeStub(u),
          userId: u,
          provider: 'mock',
          currency: CUR,
          amountMinor: 8_000,
          status: 'held',
        },
        {
          id: uuidv7(),
          challengeId: await challengeStub(u),
          userId: u,
          provider: 'mock',
          currency: CUR,
          amountMinor: 50_000,
          status: 'refunded',
        },
      ]);
      expect(await wallet.checkStake(u, 2_000, CUR)).toMatchObject({ ok: true });
      expect(await wallet.checkStake(u, 2_001, CUR)).toMatchObject({ ok: false, code: 'rg_limit' });

      const view = await limits.update(me(u), { limits: { daily: 100_000 } });
      expect(view.limits.daily).toBe(10_000); // still the old limit
      expect(view.pending).toMatchObject({ daily: 100_000 });
      expect(view.stakeUsed).toBeDefined();
      expect(await wallet.checkStake(u, 5_000, CUR)).toMatchObject({ code: 'rg_limit' });
    });

    it('a deposit past the deposit limit is credited and flagged for moderators', async () => {
      const u = await user('rg_dep', 'tier2_kyc');
      await limits.update(me(u), { depositLimits: { daily: 5_000 } });
      await deposit(u, 3_000);
      await deposit(u, 4_000);
      expect(await ledger.balance({ type: 'user_available', owner: u }, CUR)).toBe(7_000);
      const flagged = await db
        .select()
        .from(schema.auditLog)
        .where(
          and(eq(schema.auditLog.objectId, u), eq(schema.auditLog.action, 'rg.deposit_over_limit')),
        );
      expect(flagged).toHaveLength(1);
      expect(flagged[0]!.after).toMatchObject({
        period: 'daily',
        limitMinor: 5_000,
        usedMinor: 7_000,
      });
      const view = await limits.get(me(u), { currency: CUR });
      expect(view.deposit.used).toMatchObject({ daily: 7_000 });
    });

    it('a break blocks stakes and new deposit accounts, and cannot be shortened', async () => {
      const u = await user('rg_break', 'tier2_kyc');
      const first = await limits.update(me(u), { selfExcludeDays: 30 });
      const shorter = await limits.update(me(u), { selfExcludeDays: 1 });
      expect(shorter.selfExcludedUntil).toBe(first.selfExcludedUntil);
      expect(await wallet.checkStake(u, 1_000, CUR)).toMatchObject({ code: 'self_excluded' });
      await expect(deposits.channel(u, CUR)).rejects.toMatchObject({
        status: 403,
        response: { code: 'self_excluded' },
      });
    });
  });

  /** A minimal challenge row so a hold can reference it (cleaned up with the user). */
  async function challengeStub(posterId: string) {
    const [game] = await db.select().from(schema.games).where(eq(schema.games.key, 'efootball'));
    const [format] = await db
      .select()
      .from(schema.gameFormats)
      .where(eq(schema.gameFormats.gameId, game!.id))
      .limit(1);
    const id = uuidv7();
    const now = new Date();
    await db.insert(schema.challenges).values({
      id,
      gameId: game!.id,
      formatId: format!.id,
      posterId,
      status: 'cancelled',
      startsAt: now,
      endsAt: new Date(now.getTime() + 3_600_000),
      acceptanceDeadline: now,
      stakeAmountMinor: 0,
      currency: CUR,
      feeScheduleVersion: 1,
    });
    stubs.push(id);
    return id;
  }
  const stubs: string[] = [];
  afterAll(async () => {
    if (stubs.length)
      await db.delete(schema.challenges).where(inArray(schema.challenges.id, stubs));
  });
});
