import { describe, expect, it } from 'vitest';
import {
  mapTransferStatus,
  minorToNaira,
  monnifySignature,
  nairaToMinor,
  parseMonnifyEvent,
  verifyMonnifySignature,
} from './monnify.mapping';

const SECRET = 'test-client-secret';
const W = '01a2c3d4-0000-7000-8000-000000000001'; // a withdrawal id

const parse = (body: unknown) => {
  const raw = JSON.stringify(body);
  return parseMonnifyEvent(JSON.parse(raw), raw);
};

describe('Monnify signature', () => {
  it('accepts the HMAC-SHA512 of the exact raw body and refuses anything else', () => {
    const raw = '{"eventType":"SUCCESSFUL_TRANSACTION","eventData":{}}';
    const sig = monnifySignature(SECRET, raw);
    expect(sig).toMatch(/^[0-9a-f]{128}$/);
    expect(verifyMonnifySignature(SECRET, raw, sig)).toBe(true);
    expect(verifyMonnifySignature(SECRET, raw + ' ', sig)).toBe(false); // re-serialised body
    expect(verifyMonnifySignature('other-secret', raw, sig)).toBe(false);
    expect(verifyMonnifySignature(SECRET, raw, undefined)).toBe(false);
    expect(verifyMonnifySignature(SECRET, raw, 'zz')).toBe(false);
  });
});

describe('Monnify amounts (naira with kobo decimals)', () => {
  it('converts exactly, never through float multiplication', () => {
    expect(nairaToMinor(1500)).toBe(150_000);
    expect(nairaToMinor('1500.5')).toBe(150_050);
    expect(nairaToMinor(19.99)).toBe(1_999);
    expect(nairaToMinor('0.07')).toBe(7);
    expect(() => nairaToMinor('1.234')).toThrow();
    expect(() => nairaToMinor('-5')).toThrow();
    expect(minorToNaira(150_050)).toBe(1500.5);
    expect(minorToNaira(1_999)).toBe(19.99);
    expect(minorToNaira(7)).toBe(0.07);
    expect(() => minorToNaira(-1)).toThrow();
  });
});

describe('Monnify webhook events', () => {
  it('a reserved-account payment is a deposit to the named channel', () => {
    const e = parse({
      eventType: 'SUCCESSFUL_TRANSACTION',
      eventData: {
        transactionReference: 'MNFY|20261129|000123',
        amountPaid: 2500.5,
        currency: 'NGN',
        product: { type: 'RESERVED_ACCOUNT', reference: 'raise-u1-NGN' },
      },
    });
    expect(e).toEqual({
      eventId: 'SUCCESSFUL_TRANSACTION:MNFY|20261129|000123',
      eventType: 'SUCCESSFUL_TRANSACTION',
      event: {
        kind: 'deposit',
        currency: 'NGN',
        amountMinor: 250_050,
        channelReference: 'raise-u1-NGN',
      },
    });
  });

  it('payments that are not to a reserved account are stored and ignored', () => {
    const e = parse({
      eventType: 'SUCCESSFUL_TRANSACTION',
      eventData: {
        transactionReference: 'MNFY|x',
        amountPaid: 10,
        product: { type: 'WEB_SDK', reference: 'checkout-1' },
      },
    });
    expect(e.event).toEqual({ kind: 'ignored' });
  });

  it('disbursement outcomes map to paid, failed and reversed by our reference', () => {
    expect(
      parse({
        eventType: 'SUCCESSFUL_DISBURSEMENT',
        eventData: { reference: W, transactionReference: 'MFDS1', status: 'SUCCESS' },
      }),
    ).toMatchObject({
      eventId: `SUCCESSFUL_DISBURSEMENT:${W}`,
      event: { kind: 'withdrawal_paid', withdrawalId: W, providerReference: 'MFDS1' },
    });
    expect(
      parse({
        eventType: 'FAILED_DISBURSEMENT',
        eventData: { reference: W, status: 'FAILED', transactionDescription: 'Account closed' },
      }).event,
    ).toEqual({ kind: 'withdrawal_failed', withdrawalId: W, reason: 'Account closed' });
    expect(
      parse({ eventType: 'REVERSED_DISBURSEMENT', eventData: { reference: W, status: 'REVERSED' } })
        .event,
    ).toEqual({ kind: 'withdrawal_reversed', withdrawalId: W, reason: 'REVERSED' });
    // A transfer RAISE did not send (not a withdrawal id) is ignored.
    expect(
      parse({ eventType: 'SUCCESSFUL_DISBURSEMENT', eventData: { reference: 'payroll-77' } }).event,
    ).toEqual({ kind: 'ignored' });
  });

  it('a settlement moves collections to the wallet or the bank, by destination account', () => {
    const body = (destinationAccountNumber: string) => ({
      eventType: 'SETTLEMENT',
      eventData: {
        amount: '1199.00',
        settlementReference: 'LB8HG1PNZT4ATJGZXQBY',
        destinationAccountNumber,
        transactions: [{ currency: 'NGN', amountPaid: '1234.00' }],
      },
    });
    const toWallet = parseMonnifyEvent(body('9876543210'), '{}', '9876543210');
    expect(toWallet).toEqual({
      eventId: 'SETTLEMENT:LB8HG1PNZT4ATJGZXQBY',
      eventType: 'SETTLEMENT',
      event: { kind: 'settlement', currency: 'NGN', amountMinor: 119_900, destination: 'wallet' },
    });
    expect(parseMonnifyEvent(body('6000000249'), '{}', '9876543210').event).toMatchObject({
      destination: 'bank',
    });
    expect(() =>
      parse({ eventType: 'SETTLEMENT', eventData: { settlementReference: 'S1' } }),
    ).toThrow();
  });

  it('other events are stored once each and ignored; malformed bodies throw', () => {
    const a = parse({ eventType: 'REFUND_COMPLETION', eventData: { refundReference: 'R1' } });
    const b = parse({ eventType: 'REFUND_COMPLETION', eventData: { refundReference: 'R2' } });
    expect(a.event).toEqual({ kind: 'ignored' });
    expect(a.eventId).not.toBe(b.eventId);
    expect(() => parse({ eventData: {} })).toThrow();
    expect(() =>
      parse({ eventType: 'SUCCESSFUL_TRANSACTION', eventData: { amountPaid: 1 } }),
    ).toThrow();
  });
});

describe('Monnify transfer status', () => {
  it('SUCCESS/COMPLETED are paid, FAILED/REVERSED are failed, anything else is in flight', () => {
    expect(mapTransferStatus('SUCCESS', 'r')).toEqual({ status: 'paid', providerReference: 'r' });
    expect(mapTransferStatus('completed', 'r').status).toBe('paid');
    expect(mapTransferStatus('FAILED', 'r', 'Insufficient balance')).toEqual({
      status: 'failed',
      providerReference: 'r',
      reason: 'Insufficient balance',
    });
    expect(mapTransferStatus('REVERSED', 'r').status).toBe('failed');
    expect(mapTransferStatus('PENDING', 'r').status).toBe('processing');
    expect(mapTransferStatus('PENDING_AUTHORIZATION', 'r').status).toBe('processing');
    expect(mapTransferStatus(undefined, 'r').status).toBe('processing');
  });

  it('marks transfers Monnify holds for a one-time code', () => {
    expect(mapTransferStatus('PENDING_AUTHORIZATION', 'r')).toEqual({
      status: 'processing',
      providerReference: 'r',
      awaitingAuthorization: true,
    });
    expect(mapTransferStatus('OTP_EMAIL_DISPATCH_FAILED', 'r')).toMatchObject({
      awaitingAuthorization: true,
    });
    expect(mapTransferStatus('PENDING', 'r')).not.toHaveProperty('awaitingAuthorization');
  });
});
