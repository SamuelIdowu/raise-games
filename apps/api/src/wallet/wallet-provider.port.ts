import type { Tx } from '../db/tx';
import type { HeldStake } from '../ledger/ledger.math';

/**
 * WalletProvider port (Sprint 13, F13.2; TA "A WalletProvider port, with a feature flag per
 * stage and jurisdiction gating any real provider"). Sprint 19 adds the money-movement
 * calls a real provider needs: deposit channels, bank name enquiry, disbursements, and
 * verifying its own webhooks.
 *
 * Stage 1 runs every challenge through the mock with a zero stake. Stage 2 swaps in a
 * licensed provider's adapter and turns the jurisdiction flag on; nothing else changes.
 * Ledger methods are idempotent on their key and take the caller's transaction so postings
 * commit with the domain change that caused them. Network calls (deposit channel, name
 * enquiry, disburse) never run inside a database transaction.
 */
export interface WalletProviderPort {
  readonly name: string;
  /**
   * True when collections reach the provider's wallet only once it settles them (Monnify):
   * deposits are booked as waiting for settlement until its settlement callback. False when
   * a deposit is in the wallet at once (the mock).
   */
  readonly settlesCollections: boolean;
  /**
   * True when no real money can arrive (the mock, or Monnify's sandbox). The deposit screen
   * says so: tester feedback 2026-12-07 was real transfers sent to sandbox accounts.
   */
  readonly testMode: boolean;
  /** Move a stake from available to held. Returns the ledger transaction (null for 0). */
  hold(
    input: { key: string; userId: string; currency: string; amountMinor: number },
    tx: Tx,
  ): Promise<string | null>;
  /** Pay the pot minus the fee to the winner. */
  release(
    input: {
      key: string;
      holds: HeldStake[];
      winnerUserId: string;
      feeBps: number;
      currency: string;
      matchId: string;
    },
    tx: Tx,
  ): Promise<string | null>;
  /**
   * Return every held stake to its owner. The reference is the match, or the challenge
   * when it closed before anyone accepted (Sprint 18: the poster's stake is held at create).
   */
  refund(
    input: {
      key: string;
      holds: HeldStake[];
      currency: string;
      reference: { type: 'match' | 'challenge'; id: string };
    },
    tx: Tx,
  ): Promise<string | null>;
  /** Undo an earlier release or refund (a ruling changed on appeal). */
  reverse(input: { key: string; transactionId: string }, tx: Tx): Promise<string>;

  /**
   * Check a callback's signature over the raw body (each provider signs differently) and
   * translate it into a provider-neutral event. Throws 401 on a bad signature and 404 when
   * this provider has no webhook secret configured.
   */
  verifyCallback(rawBody: string, headers: CallbackHeaders): VerifiedCallback;

  /**
   * Sprint 23: read a callback that was stored earlier (its signature was checked when it
   * arrived), e.g. to assign an unmatched deposit to a player.
   */
  reparseCallback(payload: unknown): ProviderCallback;

  /**
   * Test mode only: the signed callback this provider would send for a transfer into a
   * player's deposit account, so staging can credit a tester through the real webhook path
   * when the provider's own simulator is out of reach. Null when not in test mode or when
   * no webhook secret is configured; a live provider never fabricates one.
   */
  testDepositCallback?(input: {
    channelReference: string;
    currency: string;
    amountMinor: number;
    /** Unique per simulated transfer; becomes the provider's transaction reference. */
    reference: string;
  }): { rawBody: string; headers: CallbackHeaders } | null;

  /** Create (idempotently, by `reference`) the account a player pays into. */
  createDepositChannel(input: {
    reference: string;
    userId: string;
    currency: string;
    accountName: string;
    /** Sprint 22: Monnify asks for an email and (CBN rule) a BVN or NIN. */
    customerEmail?: string;
    bvn?: string;
    nin?: string;
  }): Promise<{
    bankName: string;
    accountNumber: string;
    accountName: string;
    /** Further banks the same reserved account can be paid at (Monnify returns several). */
    alternates?: Array<{ bankName: string; accountNumber: string }>;
  }>;

  /** Bank account name enquiry, before a payout destination is saved. */
  resolveBankAccount(input: {
    bankCode: string;
    accountNumber: string;
  }): Promise<{ accountName: string; bankName: string | null }>;

  /**
   * Send a withdrawal. `reference` is the withdrawal id, so a retry after a timeout cannot
   * pay twice at the provider. The final result usually arrives later as a callback.
   */
  disburse(input: {
    reference: string;
    currency: string;
    amountMinor: number;
    bankCode: string;
    accountNumber: string;
    accountName: string;
    narration: string;
  }): Promise<DisburseResult>;

  /**
   * Sprint 22: where a transfer stands at the provider, for withdrawals stuck in
   * processing (a lost callback, or a timeout when sending).
   */
  disbursementStatus(reference: string): Promise<DisburseResult | { status: 'unknown' }>;

  /**
   * Approve a transfer the provider holds for a one-time code (Monnify with two-factor
   * approval on: the code is emailed to the merchant account). A refused code throws 400
   * and changes nothing; no answer throws a plain Error (outcome unknown).
   */
  authorizeDisbursement(reference: string, code: string): Promise<DisburseResult>;

  /** Ask the provider to send the transfer's one-time code again. */
  resendDisbursementCode(reference: string): Promise<void>;

  /** Sprint 22: banks a player can withdraw to (code + name), from the provider. */
  listBanks(): Promise<Array<{ code: string; name: string }>>;

  /**
   * Sprint 22: money the provider holds for the platform in this currency, in minor
   * units, for daily reconciliation against `provider:<name>:clearing`.
   */
  walletBalance(currency: string): Promise<number>;
}

export type CallbackHeaders = Record<string, string | string[] | undefined>;

export type DisburseResult =
  | {
      status: 'processing' | 'paid';
      providerReference: string;
      /** Sprint 23: the fee the provider charges for the transfer, when it says. */
      feeMinor?: number;
      /** Held by the provider until someone enters its one-time code (two-factor approval). */
      awaitingAuthorization?: boolean;
    }
  | { status: 'failed'; providerReference: string | null; reason: string };

export interface VerifiedCallback {
  /** The provider's unique event id (dedupe key with the provider name). */
  eventId: string;
  eventType: string;
  /** Stored as received, for audit and reconciliation. */
  payload: unknown;
  event: ProviderCallback;
}

/** What a provider callback means for us, whatever the provider's own vocabulary. */
export type ProviderCallback =
  | {
      kind: 'deposit';
      currency: string;
      amountMinor: number;
      /** The mock names the player; real providers name the deposit channel. */
      userId?: string;
      channelReference?: string;
      /** Sprint 23: what the provider kept from this deposit (credited amount is gross). */
      feeMinor?: number;
    }
  | {
      kind: 'withdrawal_paid';
      withdrawalId: string;
      providerReference?: string;
      feeMinor?: number;
    }
  | { kind: 'withdrawal_failed'; withdrawalId: string; reason: string }
  /** Sprint 22: the provider returned a transfer's money to the platform wallet. */
  | { kind: 'withdrawal_reversed'; withdrawalId: string; reason: string }
  /**
   * The provider settled collections, net of its fees, to its own wallet or to the
   * platform's bank account.
   */
  | {
      kind: 'settlement';
      currency: string;
      amountMinor: number;
      destination: 'wallet' | 'bank';
    }
  | { kind: 'ignored' };
