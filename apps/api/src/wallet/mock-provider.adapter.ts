import { createHash } from 'node:crypto';
import {
  BadRequestException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { z } from 'zod';
import { LedgerService } from '../ledger/ledger.service';
import type {
  CallbackHeaders,
  DisburseResult,
  ProviderCallback,
  VerifiedCallback,
  WalletProviderPort,
} from './wallet-provider.port';
import { SIGNATURE_HEADER, signPayload, verifySignature } from './webhook-signature';
import { NG_BANKS } from './banks';
import { LedgerBackedAdapter } from './ledger-backed.adapter';

export const MOCK_PROVIDER = 'mock';

/**
 * The Stage 1 provider: executes the provider semantics directly in our ledger. Funds
 * "outside" the platform live in `provider:mock:clearing`, which mirrors a real provider's
 * settlement account (it goes negative as money comes in).
 *
 * Sprint 19: fake deposit accounts, name enquiry and disbursements, so staging and tests can
 * run the whole deposit → stake → withdraw flow. Results arrive as signed mock webhooks.
 */
@Injectable()
export class MockProviderAdapter extends LedgerBackedAdapter implements WalletProviderPort {
  readonly name = MOCK_PROVIDER;
  readonly testMode = true;
  /** Mock deposits are in its "wallet" at once, unless a test asks it to settle later. */
  get settlesCollections(): boolean {
    return mockSettlesLater.on;
  }

  constructor(ledger: LedgerService) {
    super(ledger);
  }

  // ---------------------------------------------------------------- money movement (Sprint 19)

  /** Mock webhooks use the platform's own signature scheme and a test-only secret. */
  verifyCallback(rawBody: string, headers: CallbackHeaders): VerifiedCallback {
    const secret = process.env.MOCK_PROVIDER_WEBHOOK_SECRET;
    if (!secret) throw new NotFoundException(); // production never sets it
    const raw = headers[SIGNATURE_HEADER];
    const check = verifySignature(secret, rawBody, Array.isArray(raw) ? raw[0] : raw);
    if (!check.ok) throw new UnauthorizedException(`Invalid webhook signature (${check.reason})`);
    let parsed: z.infer<typeof mockEvent>;
    let event: ProviderCallback;
    try {
      parsed = mockEvent.parse(JSON.parse(rawBody));
      event = toCallback(parsed);
    } catch {
      throw new UnauthorizedException('Malformed webhook body');
    }
    // A real provider's status lookup agrees with the callbacks it sent; so does the mock's.
    if (event.kind === 'withdrawal_paid') {
      mockTransfers.set(event.withdrawalId, {
        status: 'paid',
        providerReference: event.providerReference ?? `mock-${event.withdrawalId}`,
      });
    } else if (event.kind === 'withdrawal_failed') {
      mockTransfers.set(event.withdrawalId, {
        status: 'failed',
        providerReference: null,
        reason: event.reason,
      });
    }
    return { eventId: parsed.id, eventType: parsed.type, payload: parsed, event };
  }

  async createDepositChannel(input: {
    reference: string;
    userId: string;
    currency: string;
    accountName: string;
  }) {
    const digits = BigInt(
      `0x${createHash('sha256').update(input.reference).digest('hex').slice(0, 15)}`,
    )
      .toString()
      .padStart(10, '0')
      .slice(-10);
    return { bankName: 'Mock Bank', accountNumber: digits, accountName: input.accountName };
  }

  async resolveBankAccount(input: { bankCode: string; accountNumber: string }) {
    if (!/^\d{10}$/.test(input.accountNumber)) {
      throw new BadRequestException('Enter the 10-digit account number.');
    }
    const name =
      mockAccountNames.get(`${input.bankCode}:${input.accountNumber}`) ??
      `MOCK ACCOUNT ${input.accountNumber.slice(-4)}`;
    return { accountName: name, bankName: `Mock bank ${input.bankCode}` };
  }

  async disburse(input: { reference: string }): Promise<DisburseResult> {
    const failure = mockDisburseFailures.shift();
    const code = mockAuthorizationCodes.shift();
    const result: DisburseResult = failure
      ? { status: 'failed', providerReference: null, reason: failure }
      : code
        ? {
            status: 'processing',
            providerReference: `mock-${input.reference}`,
            awaitingAuthorization: true,
          }
        : { status: 'processing', providerReference: `mock-${input.reference}` };
    if (code && !failure) mockPendingCodes.set(input.reference, code);
    mockTransfers.set(input.reference, result);
    return result;
  }

  /** Mock two-factor approval: the code set with `requireAuthorizationNext`. */
  async authorizeDisbursement(reference: string, code: string): Promise<DisburseResult> {
    const expected = mockPendingCodes.get(reference);
    if (!expected || expected !== code) {
      throw new BadRequestException('Monnify did not accept the code: invalid OTP');
    }
    mockPendingCodes.delete(reference);
    const result: DisburseResult = {
      status: 'processing',
      providerReference: `mock-${reference}`,
    };
    mockTransfers.set(reference, result);
    return result;
  }

  async resendDisbursementCode(reference: string): Promise<void> {
    if (!mockPendingCodes.has(reference)) {
      throw new BadRequestException('Monnify could not resend the code: no pending transfer');
    }
  }

  reparseCallback(payload: unknown): ProviderCallback {
    return toCallback(mockEvent.parse(payload));
  }

  /** The mock's own deposit callback, signed with the mock webhook secret when one is set. */
  testDepositCallback(input: {
    channelReference: string;
    currency: string;
    amountMinor: number;
    reference: string;
  }): { rawBody: string; headers: CallbackHeaders } | null {
    const secret = process.env.MOCK_PROVIDER_WEBHOOK_SECRET;
    if (!secret) return null;
    const rawBody = JSON.stringify({
      id: `sim-${input.reference}`,
      type: 'deposit.succeeded',
      data: {
        channelReference: input.channelReference,
        currency: input.currency,
        amountMinor: input.amountMinor,
      },
    });
    return {
      rawBody,
      headers: { [SIGNATURE_HEADER]: signPayload(secret, rawBody, Math.floor(Date.now() / 1000)) },
    };
  }

  // ---------------------------------------------------------------- Sprint 22

  async disbursementStatus(reference: string): Promise<DisburseResult | { status: 'unknown' }> {
    return mockTransfers.get(reference) ?? { status: 'unknown' };
  }

  async listBanks() {
    return NG_BANKS;
  }

  /** What the mock "provider" holds: the mirror image of its clearing account. */
  async walletBalance(currency: string): Promise<number> {
    return -(await this.ledger.balance(
      { type: 'provider_clearing', owner: MOCK_PROVIDER },
      currency,
    ));
  }
}

// ---------------------------------------------------------------- mock event shapes

const money = {
  currency: z.string().regex(/^[A-Z]{3}$/),
  amountMinor: z.number().int().positive(),
};

/** Envelope first; the data is checked per event type in `toCallback`. */
const mockEvent = z.object({
  id: z.string().min(1).max(200),
  type: z.string().min(1).max(100),
  data: z.record(z.string(), z.unknown()),
});

const depositData = z
  .object({
    ...money,
    userId: z.uuid().optional(),
    channelReference: z.string().optional(),
    feeMinor: z.number().int().positive().optional(),
  })
  .refine((d) => d.userId || d.channelReference, 'userId or channelReference');
const paidData = z.object({
  withdrawalId: z.uuid(),
  providerReference: z.string().optional(),
  feeMinor: z.number().int().positive().optional(),
});
const failedData = z.object({ withdrawalId: z.uuid(), reason: z.string().min(1).max(500) });
const settlementData = z.object({ ...money, destination: z.enum(['wallet', 'bank']) });
const reversedData = failedData;

/** Throws (→ 401 malformed) when a known event type carries the wrong data. */
function toCallback(e: z.infer<typeof mockEvent>): ProviderCallback {
  switch (e.type) {
    case 'deposit.succeeded':
      return { kind: 'deposit', ...depositData.parse(e.data) };
    case 'withdrawal.paid':
      return { kind: 'withdrawal_paid', ...paidData.parse(e.data) };
    case 'withdrawal.failed':
      return { kind: 'withdrawal_failed', ...failedData.parse(e.data) };
    case 'withdrawal.reversed':
      return { kind: 'withdrawal_reversed', ...reversedData.parse(e.data) };
    case 'settlement.completed':
      return { kind: 'settlement', ...settlementData.parse(e.data) };
    default:
      return { kind: 'ignored' };
  }
}

/** Test and staging hooks: the name a mock name enquiry returns, and forced failures. */
const mockAccountNames = new Map<string, string>();
const mockDisburseFailures: string[] = [];
/** What each mock transfer did, so status lookups can answer (tests can override). */
const mockTransfers = new Map<string, DisburseResult>();
/** Two-factor approval: codes the next disbursements wait for, and codes still pending. */
const mockAuthorizationCodes: string[] = [];
const mockPendingCodes = new Map<string, string>();
/** Tests: behave like Monnify, where deposits reach the wallet only at settlement. */
const mockSettlesLater = { on: false };

export const mockProviderControls = {
  setAccountName(bankCode: string, accountNumber: string, name: string) {
    mockAccountNames.set(`${bankCode}:${accountNumber}`, name);
  },
  failNextDisburse(reason: string) {
    mockDisburseFailures.push(reason);
  },
  /** Deposits wait for a `settlement.completed` event before they reach the wallet. */
  settleCollectionsLater(on: boolean) {
    mockSettlesLater.on = on;
  },
  /** The next disbursement waits for this one-time code (two-factor approval). */
  requireAuthorizationNext(code: string) {
    mockAuthorizationCodes.push(code);
  },
  /** Make a later status lookup report this result (a lost callback in tests). */
  setTransferStatus(reference: string, result: DisburseResult) {
    mockTransfers.set(reference, result);
  },
};
