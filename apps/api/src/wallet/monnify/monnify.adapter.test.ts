import { describe, expect, it } from 'vitest';
import type { LedgerService } from '../../ledger/ledger.service';
import { MonnifyAdapter } from './monnify.adapter';
import { monnifySignature } from './monnify.mapping';

const config = {
  baseUrl: 'https://sandbox.monnify.test',
  apiKey: 'MK_TEST_KEY',
  secretKey: 'secret-key-123',
  contractCode: '1234567890',
  walletAccount: '9876543210',
};

/** A fake Monnify: records calls and answers from a route table. */
function fakeMonnify(
  routes: Record<string, (body: unknown) => { status?: number; json: unknown }>,
) {
  const calls: Array<{ method: string; path: string; auth: string | null; body: unknown }> = [];
  const impl = (async (url: string | URL, init?: RequestInit) => {
    const u = new URL(String(url));
    const path = u.pathname + u.search;
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const auth = new Headers(init?.headers).get('Authorization');
    calls.push({ method: init?.method ?? 'GET', path, auth, body });
    const key = `${init?.method ?? 'GET'} ${u.pathname}`;
    const handler = routes[key];
    const res = handler
      ? handler(body)
      : { status: 404, json: { requestSuccessful: false, responseMessage: 'not found' } };
    return new Response(JSON.stringify(res.json), { status: res.status ?? 200 });
  }) as typeof fetch;
  return { impl, calls };
}

const ok = (responseBody: unknown) => ({
  json: { requestSuccessful: true, responseMessage: 'success', responseCode: '0', responseBody },
});
const login = { 'POST /api/v1/auth/login': () => ok({ accessToken: 'tok-1', expiresIn: 3600 }) };

const adapter = (routes: Parameters<typeof fakeMonnify>[0]) => {
  const f = fakeMonnify({ ...login, ...routes });
  return { a: new MonnifyAdapter({} as LedgerService, config, f.impl), calls: f.calls };
};

describe('MonnifyAdapter', () => {
  it('logs in once with Basic auth and reuses the bearer token', async () => {
    const { a, calls } = adapter({
      'GET /api/v1/banks': () =>
        ok([
          { name: 'GTBank', code: '058' },
          { name: 'Access Bank', code: '044' },
        ]),
      'GET /api/v2/disbursements/account/validate': () =>
        ok({ accountNumber: '0123456789', accountName: 'OKAFOR CHIDI', bankCode: '058' }),
    });
    expect(await a.resolveBankAccount({ bankCode: '058', accountNumber: '0123456789' })).toEqual({
      accountName: 'OKAFOR CHIDI',
      bankName: 'GTBank',
    });
    await a.listBanks(); // cached: no second banks call
    const logins = calls.filter((c) => c.path === '/api/v1/auth/login');
    expect(logins).toHaveLength(1);
    expect(logins[0]!.auth).toBe(
      `Basic ${Buffer.from('MK_TEST_KEY:secret-key-123').toString('base64')}`,
    );
    expect(calls.filter((c) => c.path.startsWith('/api/v1/banks'))).toHaveLength(1);
    expect(calls.find((c) => c.path.includes('validate'))!.auth).toBe('Bearer tok-1');
  });

  it('an unknown bank account is a clear 400, not a server error', async () => {
    const { a } = adapter({
      'GET /api/v2/disbursements/account/validate': () => ({
        status: 404,
        json: { requestSuccessful: false, responseMessage: 'Invalid account details supplied' },
      }),
    });
    await expect(
      a.resolveBankAccount({ bankCode: '058', accountNumber: '0123456789' }),
    ).rejects.toMatchObject({ status: 400 });
  });

  it('reserves an account only when the reference has none yet', async () => {
    const { a, calls } = adapter({
      'POST /api/v2/bank-transfer/reserved-accounts': () =>
        ok({
          accountReference: 'raise-u1-NGN',
          accountName: 'Chidi Okafor',
          accounts: [{ bankName: 'Moniepoint MFB', accountNumber: '5000000001' }],
        }),
    });
    const ch = await a.createDepositChannel({
      reference: 'raise-u1-NGN',
      userId: 'u1',
      currency: 'NGN',
      accountName: 'Chidi Okafor',
      customerEmail: 'chidi@example.com',
    });
    expect(ch).toEqual({
      bankName: 'Moniepoint MFB',
      accountNumber: '5000000001',
      accountName: 'Chidi Okafor',
      alternates: [],
    });
    const post = calls.find((c) => c.method === 'POST' && c.path.includes('reserved-accounts'))!;
    expect(post.body).toMatchObject({
      accountReference: 'raise-u1-NGN',
      currencyCode: 'NGN',
      contractCode: '1234567890',
      customerEmail: 'chidi@example.com',
      getAllAvailableBanks: true,
    });
  });

  it('returns every bank the reserved account can be paid at', async () => {
    const { a } = adapter({
      'POST /api/v2/bank-transfer/reserved-accounts': () =>
        ok({
          accountReference: 'raise-u2-NGN',
          accountName: 'Ada Obi',
          accounts: [
            { bankName: 'Moniepoint MFB', accountNumber: '5000000002' },
            { bankName: 'Wema bank', accountNumber: '7000000002' },
          ],
        }),
    });
    const ch = await a.createDepositChannel({
      reference: 'raise-u2-NGN',
      userId: 'u2',
      currency: 'NGN',
      accountName: 'Ada Obi',
    });
    expect(ch.accountNumber).toBe('5000000002');
    expect(ch.alternates).toEqual([{ bankName: 'Wema bank', accountNumber: '7000000002' }]);
  });

  it('is in test mode only against the sandbox', () => {
    expect(adapter({}).a.testMode).toBe(/sandbox/i.test(config.baseUrl));
    const live = new MonnifyAdapter(
      {} as LedgerService,
      { ...config, baseUrl: 'https://api.monnify.com' },
      fakeMonnify(login).impl,
    );
    expect(live.testMode).toBe(false);
  });

  it('signs a sandbox test deposit that its own webhook check reads as a deposit', () => {
    const { a } = adapter({});
    const cb = a.testDepositCallback({
      channelReference: 'raise-u1-NGN',
      currency: 'NGN',
      amountMinor: 150_050,
      reference: 'ref-1',
    });
    expect(cb).not.toBeNull();
    const verified = a.verifyCallback(cb!.rawBody, cb!.headers);
    expect(verified.event).toEqual({
      kind: 'deposit',
      currency: 'NGN',
      amountMinor: 150_050,
      channelReference: 'raise-u1-NGN',
    });
    // Each simulated transfer is its own event, so two are two deposits, not a replay.
    const again = a.testDepositCallback({
      channelReference: 'raise-u1-NGN',
      currency: 'NGN',
      amountMinor: 150_050,
      reference: 'ref-2',
    });
    expect(a.verifyCallback(again!.rawBody, again!.headers).eventId).not.toBe(verified.eventId);
  });

  it('never fabricates a deposit against the live API', () => {
    const live = new MonnifyAdapter(
      {} as LedgerService,
      { ...config, baseUrl: 'https://api.monnify.com' },
      fakeMonnify(login).impl,
    );
    expect(
      live.testDepositCallback({
        channelReference: 'raise-u1-NGN',
        currency: 'NGN',
        amountMinor: 100,
        reference: 'ref-3',
      }),
    ).toBeNull();
  });

  it('sends naira amounts from the merchant wallet; a refusal fails, a 5xx stays unknown', async () => {
    const sent: unknown[] = [];
    const { a } = adapter({
      'POST /api/v2/disbursements/single': (body) => {
        sent.push(body);
        return ok({ status: 'PENDING', reference: 'w-1', transactionReference: 'MFDS-9' });
      },
    });
    expect(
      await a.disburse({
        reference: 'w-1',
        currency: 'NGN',
        amountMinor: 150_050,
        bankCode: '058',
        accountNumber: '0123456789',
        accountName: 'OKAFOR CHIDI',
        narration: 'RAISE withdrawal',
      }),
    ).toEqual({ status: 'processing', providerReference: 'MFDS-9' });
    expect(sent[0]).toMatchObject({
      amount: 1500.5,
      reference: 'w-1',
      sourceAccountNumber: '9876543210',
    });

    const refused = adapter({
      'POST /api/v2/disbursements/single': () => ({
        status: 400,
        json: { requestSuccessful: false, responseMessage: 'Insufficient wallet balance' },
      }),
    });
    expect(
      await refused.a.disburse({
        reference: 'w-2',
        currency: 'NGN',
        amountMinor: 100,
        bankCode: '058',
        accountNumber: '0123456789',
        accountName: 'X',
        narration: 'n',
      }),
    ).toEqual({ status: 'failed', providerReference: null, reason: 'Insufficient wallet balance' });

    const down = adapter({
      'POST /api/v2/disbursements/single': () => ({ status: 502, json: {} }),
    });
    await expect(
      down.a.disburse({
        reference: 'w-3',
        currency: 'NGN',
        amountMinor: 100,
        bankCode: '058',
        accountNumber: '0123456789',
        accountName: 'X',
        narration: 'n',
      }),
    ).rejects.toThrow(/HTTP 502/);
  });

  it('authorizes a held transfer with its code; a refused code is a 400, no answer is unknown', async () => {
    const { a, calls } = adapter({
      'POST /api/v2/disbursements/single/validate-otp': () =>
        ok({ reference: 'w-1', status: 'SUCCESS', totalFee: 10.75 }),
      'POST /api/v2/disbursements/single/resend-otp': () => ok({}),
    });
    expect(await a.authorizeDisbursement('w-1', '123456')).toEqual({
      status: 'paid',
      providerReference: 'w-1',
      feeMinor: 1075,
    });
    await a.resendDisbursementCode('w-1');
    expect(calls.filter((c) => c.method === 'POST' && c.path.includes('otp'))).toMatchObject([
      { body: { reference: 'w-1', authorizationCode: '123456' } },
      { body: { reference: 'w-1' } },
    ]);

    const wrong = adapter({
      'POST /api/v2/disbursements/single/validate-otp': () => ({
        status: 400,
        json: { requestSuccessful: false, responseMessage: 'Invalid OTP', responseCode: '99' },
      }),
    });
    await expect(wrong.a.authorizeDisbursement('w-1', '000000')).rejects.toMatchObject({
      status: 400,
    });

    const down = adapter({
      'POST /api/v2/disbursements/single/validate-otp': () => ({ status: 502, json: {} }),
    });
    await expect(down.a.authorizeDisbursement('w-1', '123456')).rejects.toThrow(/HTTP 502/);
  });

  it('reads transfer status and the wallet balance in kobo', async () => {
    const { a } = adapter({
      'GET /api/v2/disbursements/single/summary': () =>
        ok({ status: 'SUCCESS', transactionReference: 'MFDS-1' }),
      'GET /api/v2/disbursements/wallet-balance': () =>
        ok({ availableBalance: 125000.75, ledgerBalance: 125000.75 }),
    });
    expect(await a.disbursementStatus('w-1')).toEqual({
      status: 'paid',
      providerReference: 'MFDS-1',
    });
    expect(await a.walletBalance('NGN')).toBe(12_500_075);
    const missing = adapter({});
    expect(await missing.a.disbursementStatus('w-x')).toEqual({ status: 'unknown' });
  });

  it('verifies webhook signatures with the client secret', () => {
    const { a } = adapter({});
    const raw = JSON.stringify({
      eventType: 'FAILED_DISBURSEMENT',
      eventData: { reference: '01a2c3d4-0000-7000-8000-000000000001', status: 'FAILED' },
    });
    const v = a.verifyCallback(raw, {
      'monnify-signature': monnifySignature('secret-key-123', raw),
    });
    expect(v.event.kind).toBe('withdrawal_failed');
    expect(() => a.verifyCallback(raw, { 'monnify-signature': 'a'.repeat(128) })).toThrow(
      /signature/,
    );
    const junk = '{"not":"monnify"}';
    expect(() =>
      a.verifyCallback(junk, { 'monnify-signature': monnifySignature('secret-key-123', junk) }),
    ).toThrow(/Malformed/);
  });
});
