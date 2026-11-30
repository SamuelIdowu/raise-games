/**
 * Sprint 23 — account infrastructure: immediate KYC (mock behind the Monnify-shaped port),
 * provider fees booked as platform costs, and assigning unmatched deposits. Needs Postgres
 * and Redis. Relay off; services called directly.
 */
process.env.NOTIFICATIONS_JOBS_DISABLED = 'true';
process.env.OUTBOX_RELAY_DISABLED = 'true';
process.env.CHAT_JOBS_DISABLED = 'true';
process.env.LEDGER_JOBS_DISABLED = 'true';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Test, TestingModule } from '@nestjs/testing';
import { v7 as uuidv7 } from 'uuid';
import { eq, inArray, or, sql } from 'drizzle-orm';

import { AppModule } from './app.module';
import type { AuthedUser } from './auth/jwt-auth.guard';
import { db, schema } from './db/client';
import { KycService } from './kyc/kyc.service';
import { LedgerService } from './ledger/ledger.service';
import { mockProviderControls } from './wallet/mock-provider.adapter';
import { MoneyAdminService } from './wallet/money-admin.service';
import { WalletService } from './wallet/wallet.service';
import { signPayload } from './wallet/webhook-signature';
import { WithdrawalsService } from './wallet/withdrawals.service';
import { retryOnDeadlock } from './test-fixtures/retry';

const SECRET = 'sprint23-test-webhook-secret';

describe('Sprint 23 - KYC, provider fees and unmatched deposits', () => {
  let moduleRef: TestingModule;
  let kyc: KycService;
  let ledger: LedgerService;
  let wallet: WalletService;
  let withdrawals: WithdrawalsService;
  let admin: AuthedUser;
  const L = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const CUR = `X${L[Math.floor(Math.random() * 26)]}${L[Math.floor(Math.random() * 26)]}`;
  const userIds: string[] = [];
  let phone = Math.floor(Math.random() * 1_000_000);
  let account = 3_000_000_000 + Math.floor(Math.random() * 1_000_000);

  async function user(tier: 'tier1_phone_verified' | 'tier2_kyc' = 'tier2_kyc', role = 'player') {
    const id = uuidv7();
    await db.insert(schema.users).values({
      id,
      phone: `+23499${(phone++).toString().padStart(8, '0')}`,
      displayName: `s23_${id.slice(-8)}`,
      identityTier: tier,
      verifiedName: tier === 'tier2_kyc' ? 'Ada Obi' : null,
      role: role as 'player' | 'admin',
    });
    userIds.push(id);
    return id;
  }
  async function webhook(type: string, data: Record<string, unknown>, id = uuidv7()) {
    const body = JSON.stringify({ id, type, data });
    return wallet.receiveWebhook('mock', body, {
      'raise-signature': signPayload(SECRET, body, Math.floor(Date.now() / 1000)),
    });
  }
  const bal = (type: 'user_available' | 'platform_expense' | 'provider_clearing', owner?: string) =>
    ledger.balance(owner ? { type, owner } : { type }, CUR);

  beforeAll(async () => {
    process.env.MOCK_PROVIDER_WEBHOOK_SECRET = SECRET;
    moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    await moduleRef.init();
    kyc = moduleRef.get(KycService);
    ledger = moduleRef.get(LedgerService);
    wallet = moduleRef.get(WalletService);
    withdrawals = moduleRef.get(WithdrawalsService);
    admin = { sub: await user('tier2_kyc', 'admin'), sid: 's', role: 'admin' } as AuthedUser;
    await moduleRef.get(MoneyAdminService).setWithdrawalLimit(admin, {
      scope: 'default',
      key: 'default',
      currency: CUR,
      minMinor: 100,
      maxPerRequestMinor: 100_000,
      dailyMaxMinor: 500_000,
      monthlyMaxMinor: 1_000_000,
      reviewThresholdMinor: 90_000,
      secondApproverThresholdMinor: 95_000,
      destinationCooldownHours: 24,
    });
  }, 60_000);

  afterAll(async () => {
    await retryOnDeadlock(async () => {
      const ws = (
        await db
          .select({ id: schema.withdrawals.id })
          .from(schema.withdrawals)
          .where(inArray(schema.withdrawals.userId, userIds))
      ).map((w) => w.id);
      await db.transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL raise.allow_purge = 'on'`);
        if (ws.length) {
          await tx.delete(schema.withdrawals).where(inArray(schema.withdrawals.id, ws));
          await tx.delete(schema.auditLog).where(inArray(schema.auditLog.objectId, ws));
          await tx.delete(schema.outboxEvents).where(inArray(schema.outboxEvents.subjectId, ws));
          await tx
            .delete(schema.providerWebhookEvents)
            .where(
              inArray(sql`${schema.providerWebhookEvents.payload}->'data'->>'withdrawalId'`, ws),
            );
        }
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
        await tx
          .delete(schema.withdrawalLimitRules)
          .where(eq(schema.withdrawalLimitRules.currency, CUR));
      });
      await db.delete(schema.outboxEvents).where(inArray(schema.outboxEvents.subjectId, userIds));
      await db
        .delete(schema.auditLog)
        .where(
          or(inArray(schema.auditLog.actorId, userIds), inArray(schema.auditLog.objectId, userIds)),
        );
      await db
        .delete(schema.payoutDestinations)
        .where(inArray(schema.payoutDestinations.userId, userIds));
      await db
        .delete(schema.depositChannels)
        .where(inArray(schema.depositChannels.userId, userIds));
      await db.delete(schema.kycIdentities).where(inArray(schema.kycIdentities.userId, userIds));
      await db.delete(schema.kycSessions).where(inArray(schema.kycSessions.userId, userIds));
      await db.delete(schema.users).where(inArray(schema.users.id, userIds));
    });
    delete process.env.MOCK_PROVIDER_WEBHOOK_SECRET;
    await moduleRef?.close();
  }, 60_000);

  describe('immediate identity checks', () => {
    const form = {
      level: 'tier2' as const,
      idType: 'bvn' as const,
      idNumber: '22345678901',
      firstName: 'Chidi',
      lastName: 'Okafor',
      dateOfBirth: '1995-03-07',
    };

    it('a match raises the tier, records the name and stores the number encrypted', async () => {
      const u = await user('tier1_phone_verified');
      const r = await kyc.verify(u, form);
      expect(r).toMatchObject({
        identityTier: 'tier2_kyc',
        kycStatus: 'verified',
        ageVerificationStatus: 'verified',
        verifiedName: 'Chidi Okafor',
        reason: null,
      });
      const [id] = await db
        .select()
        .from(schema.kycIdentities)
        .where(eq(schema.kycIdentities.userId, u));
      expect(id).toMatchObject({ idType: 'bvn', idLast4: '8901', dateOfBirth: '1995-03-07' });
      expect(id!.idNumberEnc).not.toContain('22345678901');
      // Checking again once verified costs nothing and changes nothing.
      expect((await kyc.verify(u, form)).identityTier).toBe('tier2_kyc');
      const sessions = await db
        .select()
        .from(schema.kycSessions)
        .where(eq(schema.kycSessions.userId, u));
      expect(sessions).toHaveLength(1);
    });

    it('under 18 is refused before any paid check; a failed match explains why', async () => {
      const young = await user('tier1_phone_verified');
      await expect(kyc.verify(young, { ...form, dateOfBirth: '2010-01-01' })).rejects.toMatchObject(
        { status: 403, response: { code: 'under_age' } },
      );
      expect(
        await db.select().from(schema.kycSessions).where(eq(schema.kycSessions.userId, young)),
      ).toHaveLength(0);

      const u = await user('tier1_phone_verified');
      const r = await kyc.verify(u, { ...form, idNumber: '12345670000' });
      expect(r).toMatchObject({ identityTier: 'tier1_phone_verified', kycStatus: 'rejected' });
      expect(r.reason).toMatch(/could not verify/i);
      expect(
        await db.select().from(schema.kycIdentities).where(eq(schema.kycIdentities.userId, u)),
      ).toHaveLength(0);
    });
  });

  describe('provider fees', () => {
    it('a deposit credits the player in full and books what the provider kept as a cost', async () => {
      const u = await user();
      const expenseBefore = await bal('platform_expense');
      await webhook('deposit.succeeded', {
        userId: u,
        currency: CUR,
        amountMinor: 100_000,
        feeMinor: 1_075,
      });
      expect(await bal('user_available', u)).toBe(100_000);
      expect((await bal('platform_expense')) - expenseBefore).toBe(-1_075);
    });

    it('a paid transfer books its fee once, from the callback or the status sweep', async () => {
      const u = await user();
      await webhook('deposit.succeeded', { userId: u, currency: CUR, amountMinor: 50_000 });
      const accountNumber = String(account++);
      mockProviderControls.setAccountName('058', accountNumber, 'OBI ADA');
      const d = await withdrawals.addDestination(u, { bankCode: '058', accountNumber });
      await db
        .update(schema.payoutDestinations)
        .set({ usableAfter: new Date(Date.now() - 1000) })
        .where(eq(schema.payoutDestinations.id, d.id));
      const req = (amountMinor: number) =>
        withdrawals.request(u, {
          destinationId: d.id,
          amountMinor,
          currency: CUR,
          idempotencyKey: uuidv7(),
        });

      const before = await bal('platform_expense');
      const w1 = await req(10_000);
      await webhook('withdrawal.paid', { withdrawalId: w1.id, feeMinor: 3_500 });
      await webhook('withdrawal.paid', { withdrawalId: w1.id, feeMinor: 3_500 }); // resend
      expect((await bal('platform_expense')) - before).toBe(-3_500);

      const w2 = await req(10_000);
      mockProviderControls.setTransferStatus(w2.id, {
        status: 'paid',
        providerReference: 'MFDS-2',
        feeMinor: 3_500,
      });
      await db
        .update(schema.withdrawals)
        .set({ updatedAt: new Date(Date.now() - 3_600_000) })
        .where(eq(schema.withdrawals.id, w2.id));
      await withdrawals.reconcileProcessing(30 * 60_000);
      expect((await bal('platform_expense')) - before).toBe(-7_000);
      const [row] = await db
        .select()
        .from(schema.withdrawals)
        .where(eq(schema.withdrawals.id, w2.id));
      expect(row).toMatchObject({ status: 'paid', providerFeeMinor: 3_500 });
    });
  });

  describe('unmatched deposits', () => {
    it('an admin assigns money nobody could be matched to, once, with an audit line', async () => {
      const u = await user();
      const r = await webhook('deposit.succeeded', {
        channelReference: `unknown-${uuidv7()}`,
        currency: CUR,
        amountMinor: 4_200,
      });
      expect(r.status).toBe('failed: unmatched deposit');
      const listed = (await wallet.unmatchedDeposits(admin)).find(
        (x) => x.currency === CUR && x.amountMinor === 4_200,
      );
      expect(listed).toBeDefined();

      await expect(
        wallet.assignUnmatchedDeposit(
          { ...admin, role: 'moderator' } as AuthedUser,
          listed!.id,
          u,
          'checked',
        ),
      ).rejects.toMatchObject({ status: 403 });
      expect(
        await wallet.assignUnmatchedDeposit(admin, listed!.id, u, 'Matched by bank narration'),
      ).toEqual({
        status: 'applied',
      });
      expect(await bal('user_available', u)).toBe(4_200);
      await expect(
        wallet.assignUnmatchedDeposit(admin, listed!.id, u, 'again please'),
      ).rejects.toMatchObject({ status: 409 });
      const [log] = await db
        .select()
        .from(schema.auditLog)
        .where(eq(schema.auditLog.objectId, listed!.id));
      expect(log).toMatchObject({
        action: 'wallet.unmatched_deposit_assigned',
        actorId: admin.sub,
      });
      await db.delete(schema.auditLog).where(eq(schema.auditLog.objectId, listed!.id));
      await db
        .delete(schema.providerWebhookEvents)
        .where(eq(schema.providerWebhookEvents.id, listed!.id));
    });
  });

  it('the books still net to zero', async () => {
    expect((await ledger.checkInvariants()).issues).toEqual([]);
  });
});
