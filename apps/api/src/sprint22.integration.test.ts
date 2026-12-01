/**
 * Sprint 22 — go-live plumbing on the mock provider: transfers reversed after payment,
 * the status sweep for withdrawals stuck in processing, provider balance reconciliation,
 * and the provider's bank list. Needs Postgres and Redis.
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
import { LedgerService } from './ledger/ledger.service';
import { mockProviderControls } from './wallet/mock-provider.adapter';
import { MoneyAdminService } from './wallet/money-admin.service';
import { ProviderRegistry } from './wallet/provider.registry';
import { ReconciliationService } from './wallet/reconciliation.service';
import { WalletService } from './wallet/wallet.service';
import { signPayload } from './wallet/webhook-signature';
import { WithdrawalsService } from './wallet/withdrawals.service';
import { retryOnDeadlock } from './test-fixtures/retry';

const SECRET = 'sprint22-test-webhook-secret';

describe('Sprint 22 - provider status, reversals and reconciliation', () => {
  let moduleRef: TestingModule;
  let ledger: LedgerService;
  let wallet: WalletService;
  let withdrawals: WithdrawalsService;
  let reconciliation: ReconciliationService;
  const L = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const CUR = `X${L[Math.floor(Math.random() * 26)]}${L[Math.floor(Math.random() * 26)]}`;
  const userIds: string[] = [];
  let phone = Math.floor(Math.random() * 1_000_000);
  let account = 2_000_000_000 + Math.floor(Math.random() * 1_000_000);

  async function user(role: 'player' | 'admin' = 'player') {
    const id = uuidv7();
    await db.insert(schema.users).values({
      id,
      phone: `+23498${(phone++).toString().padStart(8, '0')}`,
      displayName: `s22_${id.slice(-8)}`,
      identityTier: 'tier2_kyc',
      verifiedName: 'Ada Obi',
      role,
    });
    userIds.push(id);
    return id;
  }
  async function webhook(type: string, data: Record<string, unknown>) {
    const body = JSON.stringify({ id: uuidv7(), type, data });
    return wallet.receiveWebhook('mock', body, {
      'raise-signature': signPayload(SECRET, body, Math.floor(Date.now() / 1000)),
    });
  }
  async function readyAccount(userId: string) {
    const accountNumber = String(account++);
    mockProviderControls.setAccountName('058', accountNumber, 'OBI ADA');
    const d = await withdrawals.addDestination(userId, { bankCode: '058', accountNumber });
    await db
      .update(schema.payoutDestinations)
      .set({ usableAfter: new Date(Date.now() - 1000) })
      .where(eq(schema.payoutDestinations.id, d.id));
    return d;
  }
  const avail = (u: string) => ledger.balance({ type: 'user_available', owner: u }, CUR);

  beforeAll(async () => {
    process.env.MOCK_PROVIDER_WEBHOOK_SECRET = SECRET;
    moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    await moduleRef.init();
    ledger = moduleRef.get(LedgerService);
    wallet = moduleRef.get(WalletService);
    withdrawals = moduleRef.get(WithdrawalsService);
    reconciliation = moduleRef.get(ReconciliationService);
    const admin = await user('admin');
    await moduleRef
      .get(MoneyAdminService)
      .setWithdrawalLimit({ sub: admin, sid: 's', role: 'admin' } as AuthedUser, {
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
      await db.delete(schema.users).where(inArray(schema.users.id, userIds));
    });
    delete process.env.MOCK_PROVIDER_WEBHOOK_SECRET;
    await moduleRef?.close();
  }, 60_000);

  const withdraw = (u: string, destinationId: string, amountMinor: number) =>
    withdrawals.request(u, { destinationId, amountMinor, currency: CUR, idempotencyKey: uuidv7() });

  it('a transfer reversed after it was paid gives the money back to the player', async () => {
    const u = await user();
    await webhook('deposit.succeeded', { userId: u, currency: CUR, amountMinor: 10_000 });
    const d = await readyAccount(u);
    const w = await withdraw(u, d.id, 6_000);
    await webhook('withdrawal.paid', { withdrawalId: w.id });
    expect(await avail(u)).toBe(4_000);

    const r = await webhook('withdrawal.reversed', {
      withdrawalId: w.id,
      reason: 'Beneficiary bank returned it',
    });
    expect(r.status).toBe('applied');
    expect(await avail(u)).toBe(10_000);
    const [row] = await db.select().from(schema.withdrawals).where(eq(schema.withdrawals.id, w.id));
    expect(row).toMatchObject({
      status: 'reversed',
      failureReason: 'Beneficiary bank returned it',
    });
    // A repeat reversal posts nothing more.
    expect(
      (await webhook('withdrawal.reversed', { withdrawalId: w.id, reason: 'again' })).status,
    ).toBe('recorded');
    expect(await avail(u)).toBe(10_000);
  });

  it('the status sweep settles withdrawals whose callback never came', async () => {
    const u = await user();
    await webhook('deposit.succeeded', { userId: u, currency: CUR, amountMinor: 20_000 });
    const d = await readyAccount(u);
    const paid = await withdraw(u, d.id, 5_000);
    const failed = await withdraw(u, d.id, 5_000);
    const still = await withdraw(u, d.id, 5_000);
    mockProviderControls.setTransferStatus(paid.id, {
      status: 'paid',
      providerReference: 'MFDS-OK',
    });
    mockProviderControls.setTransferStatus(failed.id, {
      status: 'failed',
      providerReference: null,
      reason: 'Account closed',
    });
    // Only rows that have been processing for a while are looked up.
    expect(await withdrawals.reconcileProcessing(60 * 60_000)).toBe(0);
    await db
      .update(schema.withdrawals)
      .set({ updatedAt: new Date(Date.now() - 2 * 3_600_000) })
      .where(inArray(schema.withdrawals.id, [paid.id, failed.id, still.id]));
    expect(await withdrawals.reconcileProcessing(30 * 60_000)).toBe(2);

    const rows = await db
      .select({ id: schema.withdrawals.id, status: schema.withdrawals.status })
      .from(schema.withdrawals)
      .where(inArray(schema.withdrawals.id, [paid.id, failed.id, still.id]));
    const status = Object.fromEntries(rows.map((r) => [r.id, r.status]));
    expect(status[paid.id]).toBe('paid');
    expect(status[failed.id]).toBe('failed');
    expect(status[still.id]).toBe('processing');
    expect(await ledger.balance({ type: 'user_withdrawing', owner: u }, CUR)).toBe(10_000);
  });

  it('a transfer held for a one-time code waits for an admin to enter it', async () => {
    const u = await user();
    const adminId = await user('admin');
    const admin = { sub: adminId, sid: 's', role: 'admin' } as AuthedUser;
    await webhook('deposit.succeeded', { userId: u, currency: CUR, amountMinor: 10_000 });
    const d = await readyAccount(u);

    mockProviderControls.requireAuthorizationNext('123456');
    const w = await withdraw(u, d.id, 4_000);
    expect(w.status).toBe('processing');
    const held = await withdrawals.detail(admin, w.id);
    expect(held.awaitingAuthorization).toBe(true);

    // Nobody authorizes their own withdrawal; a wrong code changes nothing.
    await expect(
      withdrawals.authorize({ sub: u, sid: 's', role: 'admin' } as AuthedUser, w.id, '123456'),
    ).rejects.toMatchObject({ status: 403 });
    await expect(withdrawals.authorize(admin, w.id, '000000')).rejects.toMatchObject({
      status: 400,
    });
    expect((await withdrawals.detail(admin, w.id)).awaitingAuthorization).toBe(true);
    await withdrawals.resendCode(admin, w.id);

    const done = await withdrawals.authorize(admin, w.id, '123456');
    expect(done.status).toBe('processing');
    expect((await withdrawals.detail(admin, w.id)).awaitingAuthorization).toBe(false);
    await expect(withdrawals.authorize(admin, w.id, '123456')).rejects.toMatchObject({
      status: 409,
    });

    await webhook('withdrawal.paid', { withdrawalId: w.id });
    expect((await withdrawals.detail(admin, w.id)).status).toBe('paid');
    expect(await avail(u)).toBe(6_000);
  });

  it('the status sweep flags transfers the provider holds for a code', async () => {
    const u = await user();
    const adminId = await user('admin');
    const admin = { sub: adminId, sid: 's', role: 'admin' } as AuthedUser;
    await webhook('deposit.succeeded', { userId: u, currency: CUR, amountMinor: 10_000 });
    const d = await readyAccount(u);
    const w = await withdraw(u, d.id, 3_000);
    mockProviderControls.setTransferStatus(w.id, {
      status: 'processing',
      providerReference: `mock-${w.id}`,
      awaitingAuthorization: true,
    });
    await db
      .update(schema.withdrawals)
      .set({ updatedAt: new Date(Date.now() - 2 * 3_600_000) })
      .where(eq(schema.withdrawals.id, w.id));
    await withdrawals.reconcileProcessing(30 * 60_000);
    const row = await withdrawals.detail(admin, w.id);
    expect(row).toMatchObject({ status: 'processing', awaitingAuthorization: true });
  });

  it('reconciliation compares each provider balance with its clearing account', async () => {
    const issues = (await reconciliation.providerBalances()).filter(
      (i) => 'currency' in i && i.currency === CUR,
    );
    expect(issues).toEqual([]); // the mock's balance mirrors its clearing account exactly

    // A provider that disagrees is reported with both figures: more than the books is never
    // right; less is right only by up to the withdrawals still in flight.
    const registry = moduleRef.get(ProviderRegistry);
    const mock = registry.mockProvider;
    const original = mock.walletBalance.bind(mock);
    const mismatch = async () =>
      (await reconciliation.providerBalances()).find(
        (i) => i.kind === 'provider_balance_mismatch' && i.currency === CUR,
      ) as { provider: string; ledgerMinor: number; providerMinor: number; inFlightMinor: number };
    try {
      mock.walletBalance = async (c: string) => (await original(c)) + 150;
      const over = await mismatch();
      expect(over).toMatchObject({ provider: 'mock' });
      expect(over.providerMinor - over.ledgerMinor).toBe(150);

      // Earlier tests left withdrawals in processing: up to that much short is fine.
      const { rows } = await db.execute<{ total: string }>(sql`
        SELECT coalesce(sum(amount_minor + coalesce(provider_fee_minor, 10000)), 0)::text AS total
        FROM withdrawals WHERE provider = 'mock' AND currency = ${CUR} AND status = 'processing'`);
      const inFlight = Number(rows[0]!.total);
      expect(inFlight).toBeGreaterThan(0);
      mock.walletBalance = async (c: string) => (await original(c)) - inFlight;
      expect(await mismatch()).toBeUndefined();
      mock.walletBalance = async (c: string) => (await original(c)) - inFlight - 1;
      expect((await mismatch()).inFlightMinor).toBe(inFlight);
    } finally {
      mock.walletBalance = original;
    }
  });

  it('deposits wait for settlement; the settlement moves them to the wallet or the bank', async () => {
    const u = await user();
    const adminId = await user('admin');
    const admin = { sub: adminId, sid: 's', role: 'admin' } as AuthedUser;
    const clearing = () => ledger.balance({ type: 'provider_clearing', owner: 'mock' }, CUR);
    const settling = () => ledger.balance({ type: 'provider_settlement', owner: 'mock' }, CUR);
    const treasury = () => ledger.balance({ type: 'platform_treasury' }, CUR);

    mockProviderControls.settleCollectionsLater(true);
    try {
      const [c0, s0, t0] = [await clearing(), await settling(), await treasury()];
      // ₦100 paid in, ₦1.50 kept by the provider: the player gets ₦100, ₦98.50 waits.
      await webhook('deposit.succeeded', {
        userId: u,
        currency: CUR,
        amountMinor: 10_000,
        feeMinor: 150,
      });
      expect(await avail(u)).toBe(10_000);
      expect(await clearing()).toBe(c0); // not in the wallet yet
      expect(await settling()).toBe(s0 - 9_850);
      // Inside the settlement window: nothing overdue.
      const overdue = (await reconciliation.providerBalances()).filter(
        (i) => i.kind === 'settlement_overdue' && i.currency === CUR,
      );
      expect(overdue).toEqual([]);

      // Settled into the wallet: it now counts toward the wallet balance.
      const settled = await webhook('settlement.completed', {
        currency: CUR,
        amountMinor: 9_850,
        destination: 'wallet',
      });
      expect(settled.status).toBe('applied');
      expect(await settling()).toBe(s0);
      expect(await clearing()).toBe(c0 - 9_850);

      // A settlement to the bank leaves the provider altogether.
      await webhook('deposit.succeeded', { userId: u, currency: CUR, amountMinor: 5_000 });
      await webhook('settlement.completed', {
        currency: CUR,
        amountMinor: 5_000,
        destination: 'bank',
      });
      expect(await settling()).toBe(s0);
      expect(await clearing()).toBe(c0 - 9_850);
      expect(await treasury()).toBe(t0 - 5_000);
    } finally {
      mockProviderControls.settleCollectionsLater(false);
    }

    // The platform tops the wallet up by hand; the same bank reference books once.
    const money = moduleRef.get(MoneyAdminService);
    const ref = `TOPUP-${uuidv7().slice(-8)}`;
    const before = await clearing();
    const first = await money.recordWalletTransfer(admin, {
      provider: 'mock',
      currency: CUR,
      direction: 'in',
      amountMinor: 20_000,
      bankReference: ref,
      note: 'Fund withdrawals',
    });
    const again = await money.recordWalletTransfer(admin, {
      provider: 'mock',
      currency: CUR,
      direction: 'in',
      amountMinor: 20_000,
      bankReference: ref,
      note: 'Fund withdrawals',
    });
    expect(again).toEqual({ transactionId: first.transactionId, replayed: true });
    expect(await clearing()).toBe(before - 20_000);
    await expect(
      money.recordWalletTransfer({ sub: u, sid: 's', role: 'player' } as AuthedUser, {
        provider: 'mock',
        currency: CUR,
        direction: 'out',
        amountMinor: 1,
        bankReference: 'NOPE-1',
        note: 'not an admin',
      }),
    ).rejects.toMatchObject({ status: 403 });
    expect((await ledger.checkInvariants()).issues).toEqual([]);
  });

  it('the provider supplies the bank list', async () => {
    const banks = await moduleRef
      .get(ProviderRegistry)
      .resolve(null)
      .then((p) => p.listBanks());
    expect(banks.length).toBeGreaterThan(10);
    expect(banks).toContainEqual({ code: '058', name: 'GTBank' });
  });

  it('the books still net to zero', async () => {
    expect((await ledger.checkInvariants()).issues).toEqual([]);
  });
});
