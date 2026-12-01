import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { DisburseResult, ProviderCallback } from '../wallet-provider.port';

/**
 * Sprint 22: everything Monnify-specific that is not an HTTP call, kept in one pure module
 * so the assumptions are in one place and tested.
 *
 * Checked against the Monnify sandbox on 2026-11-29 (scratch probe, real adapter):
 * - login (/api/v1/auth/login → accessToken, expiresIn), banks (/api/v1/banks → code, name),
 *   wallet balance (/api/v2/disbursements/wallet-balance → availableBalance, naira),
 *   reserve account (POST v2; GET by reference 404s "Cannot find reserved account" when
 *   absent; accounts[].bankName/accountNumber/accountName), single disbursement (amount in
 *   naira; status PENDING_AUTHORIZATION when the wallet has 2FA on), transfer summary
 *   (status, transactionReference, transactionDescription; 404 for an unknown reference).
 * - Name enquiry: v1 is deprecated (HTTP 422); v2 is GET with accountNumber and bankCode
 *   and answers 404 "Invalid account details supplied" for a bad account.
 * Still to confirm: the v2 name-enquiry success field (`accountName` assumed) and the
 * webhook eventData field names (needs a public webhook URL). Signature: HMAC-SHA512 of the
 * raw body keyed with the client secret, as Monnify's code samples show.
 */

export const MONNIFY = 'monnify';
export const MONNIFY_SIGNATURE_HEADER = 'monnify-signature';

/** API paths (all confirmed in the sandbox, 2026-11-29). */
export const MONNIFY_PATHS = {
  login: '/api/v1/auth/login',
  reserveAccount: '/api/v2/bank-transfer/reserved-accounts',
  reservedAccount: (ref: string) =>
    `/api/v2/bank-transfer/reserved-accounts/${encodeURIComponent(ref)}`,
  validateAccount: (accountNumber: string, bankCode: string) =>
    `/api/v2/disbursements/account/validate?accountNumber=${encodeURIComponent(accountNumber)}&bankCode=${encodeURIComponent(bankCode)}`,
  disburse: '/api/v2/disbursements/single',
  /** Two-factor approval (developers.monnify.com, "Authorize Single Transfer"). */
  authorizeDisbursement: '/api/v2/disbursements/single/validate-otp',
  resendDisbursementCode: '/api/v2/disbursements/single/resend-otp',
  disbursementSummary: (ref: string) =>
    `/api/v2/disbursements/single/summary?reference=${encodeURIComponent(ref)}`,
  banks: '/api/v1/banks',
  walletBalance: (account: string) =>
    `/api/v2/disbursements/wallet-balance?accountNumber=${encodeURIComponent(account)}`,
} as const;

// ---------------------------------------------------------------- signature

/** HMAC-SHA512 of the raw body keyed with the client secret, hex, compared in constant time. */
export function monnifySignature(secret: string, rawBody: string): string {
  return createHmac('sha512', secret).update(rawBody, 'utf8').digest('hex');
}

export function verifyMonnifySignature(
  secret: string,
  rawBody: string,
  header: string | undefined,
): boolean {
  if (!header || !/^[0-9a-f]{128}$/i.test(header)) return false;
  const expected = Buffer.from(monnifySignature(secret, rawBody), 'hex');
  const given = Buffer.from(header, 'hex');
  return given.length === expected.length && timingSafeEqual(given, expected);
}

// ---------------------------------------------------------------- amounts

/**
 * Monnify amounts are naira with up to two decimals (e.g. 1500.5). Converted through the
 * decimal string, never float multiplication, so 19.99 is exactly 1999 kobo.
 */
export function nairaToMinor(value: number | string): number {
  const text = typeof value === 'number' ? value.toFixed(2) : value.trim();
  if (!/^\d+(\.\d{1,2})?$/.test(text)) throw new Error(`Not a naira amount: ${value}`);
  const [whole, frac = ''] = text.split('.');
  const minor = Number(whole) * 100 + Number(frac.padEnd(2, '0'));
  if (!Number.isSafeInteger(minor)) throw new Error(`Amount out of range: ${value}`);
  return minor;
}

/** Kobo → the naira number Monnify expects (two decimals, exact for integer kobo). */
export function minorToNaira(minor: number): number {
  if (!Number.isSafeInteger(minor) || minor < 0) throw new Error(`Bad minor amount: ${minor}`);
  return Number(`${Math.floor(minor / 100)}.${String(minor % 100).padStart(2, '0')}`);
}

// ---------------------------------------------------------------- webhooks

const envelope = z.object({
  eventType: z.string().min(1).max(100),
  eventData: z.record(z.string(), z.unknown()),
});

const amount = z.union([z.number().nonnegative(), z.string().regex(/^\d+(\.\d{1,2})?$/)]);

const collection = z.object({
  transactionReference: z.string().min(1).max(200),
  amountPaid: amount,
  /** Assumed: what Monnify settles after its fee (the fee is amountPaid − settlementAmount). */
  settlementAmount: amount.optional(),
  currency: z
    .string()
    .regex(/^[A-Z]{3}$/)
    .optional(),
  product: z.object({ type: z.string(), reference: z.string().min(1).max(200) }),
});

const disbursement = z.object({
  reference: z.string().min(1).max(200),
  fee: amount.optional(),
  transactionReference: z.string().max(200).optional(),
  status: z.string().optional(),
  transactionDescription: z.string().max(500).optional(),
});

/** developers.monnify.com "Webhook Events": SETTLEMENT, with the amount net of fees. */
const settlement = z.object({
  amount,
  settlementReference: z.string().min(1).max(200),
  destinationAccountNumber: z.string().max(40).optional(),
  transactions: z
    .array(
      z
        .object({
          currency: z
            .string()
            .regex(/^[A-Z]{3}$/)
            .optional(),
        })
        .passthrough(),
    )
    .optional(),
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface ParsedMonnifyEvent {
  eventId: string;
  eventType: string;
  event: ProviderCallback;
}

/**
 * Turn a verified webhook body into a provider-neutral event. Throws on a malformed body
 * (the caller answers 401). The event id is the event type plus Monnify's own reference,
 * so each distinct notification is stored once and a resend is a no-op.
 */
export function parseMonnifyEvent(
  body: unknown,
  rawBody: string,
  /** The disbursement wallet: a settlement paid into it stays with Monnify. */
  walletAccount?: string,
): ParsedMonnifyEvent {
  const e = envelope.parse(body);
  switch (e.eventType) {
    case 'SETTLEMENT': {
      const d = settlement.parse(e.eventData);
      // Assumed (not yet seen live): wallet settlement names the wallet's account number.
      // A misread destination shows up as a reconciliation mismatch, never as lost money.
      const toWallet = Boolean(walletAccount) && d.destinationAccountNumber === walletAccount;
      return {
        eventId: `${e.eventType}:${d.settlementReference}`,
        eventType: e.eventType,
        event: {
          kind: 'settlement',
          currency: d.transactions?.find((t) => t.currency)?.currency ?? 'NGN',
          amountMinor: nairaToMinor(d.amount),
          destination: toWallet ? 'wallet' : 'bank',
        },
      };
    }
    case 'SUCCESSFUL_TRANSACTION': {
      const d = collection.parse(e.eventData);
      const eventId = `${e.eventType}:${d.transactionReference}`;
      if (d.product.type !== 'RESERVED_ACCOUNT') {
        return { eventId, eventType: e.eventType, event: { kind: 'ignored' } };
      }
      const gross = nairaToMinor(d.amountPaid);
      const settled = d.settlementAmount === undefined ? null : nairaToMinor(d.settlementAmount);
      const fee = settled !== null && settled < gross ? gross - settled : 0;
      return {
        eventId,
        eventType: e.eventType,
        event: {
          kind: 'deposit',
          currency: d.currency ?? 'NGN',
          amountMinor: gross,
          channelReference: d.product.reference,
          ...(fee > 0 ? { feeMinor: fee } : {}),
        },
      };
    }
    case 'SUCCESSFUL_DISBURSEMENT':
    case 'FAILED_DISBURSEMENT':
    case 'REVERSED_DISBURSEMENT': {
      const d = disbursement.parse(e.eventData);
      const eventId = `${e.eventType}:${d.reference}`;
      // Our reference is the withdrawal id; anything else was not sent by RAISE.
      if (!UUID.test(d.reference)) {
        return { eventId, eventType: e.eventType, event: { kind: 'ignored' } };
      }
      const reason = d.transactionDescription ?? d.status ?? 'Transfer did not complete';
      const event: ProviderCallback =
        e.eventType === 'SUCCESSFUL_DISBURSEMENT'
          ? {
              kind: 'withdrawal_paid',
              withdrawalId: d.reference,
              ...(d.transactionReference ? { providerReference: d.transactionReference } : {}),
              ...(d.fee !== undefined && nairaToMinor(d.fee) > 0
                ? { feeMinor: nairaToMinor(d.fee) }
                : {}),
            }
          : e.eventType === 'FAILED_DISBURSEMENT'
            ? { kind: 'withdrawal_failed', withdrawalId: d.reference, reason }
            : { kind: 'withdrawal_reversed', withdrawalId: d.reference, reason };
      return { eventId, eventType: e.eventType, event };
    }
    default: {
      // Other events (settlements, refunds…) are stored for audit and not acted on.
      const digest = createHash('sha256').update(rawBody).digest('hex').slice(0, 32);
      return {
        eventId: `${e.eventType}:${digest}`,
        eventType: e.eventType,
        event: { kind: 'ignored' },
      };
    }
  }
}

// ---------------------------------------------------------------- disbursement status

/**
 * Statuses Monnify uses for a transfer held for its one-time code (two-factor approval on
 * the disbursement wallet). OTP_EMAIL_DISPATCH_FAILED: the code email did not go out.
 */
const AWAITING_AUTHORIZATION = new Set(['PENDING_AUTHORIZATION', 'OTP_EMAIL_DISPATCH_FAILED']);

/**
 * Monnify transfer status → ours. SUCCESS/COMPLETED: credited; FAILED/REVERSED: not;
 * PENDING_AUTHORIZATION: in progress, but nothing moves until an admin enters the code.
 */
export function mapTransferStatus(
  status: string | undefined,
  providerReference: string,
  reason?: string,
  fee?: number | string,
): DisburseResult {
  const s = (status ?? '').toUpperCase();
  const feeMinor = fee === undefined || fee === null ? undefined : nairaToMinor(fee);
  const withFee = feeMinor && feeMinor > 0 ? { feeMinor } : {};
  if (s === 'SUCCESS' || s === 'COMPLETED')
    return { status: 'paid', providerReference, ...withFee };
  if (s === 'FAILED' || s === 'REVERSED' || s === 'EXPIRED') {
    return { status: 'failed', providerReference, reason: reason ?? `Transfer ${s.toLowerCase()}` };
  }
  return {
    status: 'processing',
    providerReference,
    ...withFee,
    ...(AWAITING_AUTHORIZATION.has(s) ? { awaitingAuthorization: true } : {}),
  };
}

/** Monnify's response wrapper. */
export const monnifyResponse = z.object({
  requestSuccessful: z.boolean(),
  responseMessage: z.string().optional(),
  responseCode: z.string().optional(),
  responseBody: z.unknown().optional(),
});
