import { createHash } from 'node:crypto';

/**
 * Pure ledger rules (Sprint 13, F13.1). No I/O: the service applies these inside a
 * transaction, and the property tests fuzz them directly.
 *
 * Money is integer minor units with an ISO 4217 code; there are no floats anywhere.
 */

/**
 * Account types. Stage 2 (Sprint 18) adds two per-user buckets:
 * - `user_pending`: winnings waiting out the dispute window (not withdrawable yet);
 * - `user_withdrawing`: money a player asked to withdraw, until the provider pays it.
 */
export type AccountType =
  | 'user_available'
  | 'user_held'
  | 'user_pending'
  | 'user_withdrawing'
  | 'platform_fee'
  /**
   * Sprint 23: what providers keep as fees (collection and transfer fees). It may go
   * negative: its balance is the platform's running cost, booked against the clearing
   * account so the books always equal what the provider actually holds.
   */
  | 'platform_expense'
  /**
   * Money the provider holds in the wallet it pays withdrawals from (`walletBalance`).
   * Reconciliation compares the two.
   */
  | 'provider_clearing'
  /**
   * Collections the provider received but has not settled yet (Monnify settles deposits
   * later, to its wallet or to the platform's bank). Its SETTLEMENT callback empties it.
   */
  | 'provider_settlement'
  /**
   * The platform's own bank account, on the books only as the other side of money moved
   * between it and a provider wallet (top-ups, sweeps, collections settled to the bank).
   */
  | 'platform_treasury';

export const USER_ACCOUNT_TYPES = [
  'user_available',
  'user_held',
  'user_pending',
  'user_withdrawing',
] as const satisfies readonly AccountType[];

export function isUserAccount(type: AccountType): boolean {
  return (USER_ACCOUNT_TYPES as readonly AccountType[]).includes(type);
}

export type TransactionKind =
  | 'hold'
  | 'release'
  | 'refund'
  | 'payout'
  | 'deposit'
  | 'withdrawal'
  | 'withdrawal_request'
  | 'withdrawal_return'
  | 'reversal'
  | 'adjustment'
  | 'provider_fee'
  /** Collections settled by the provider (to its wallet or to the platform's bank). */
  | 'settlement'
  /** Money moved by the platform between its bank and a provider wallet. */
  | 'treasury_transfer';

/** A logical account; the service resolves it to a row (creating it on first use). */
export interface AccountKey {
  type: AccountType;
  /** User id for user_* accounts, provider name for provider_clearing, absent otherwise. */
  owner?: string;
}

export interface Leg {
  account: AccountKey;
  amountMinor: number;
}

export interface PostingRequest {
  idempotencyKey: string;
  kind: TransactionKind;
  currency: string;
  legs: Leg[];
  reference?: { type: string; id: string };
}

export class LedgerRuleError extends Error {}

export const CURRENCY_RE = /^[A-Z]{3}$/;

export function accountRef(key: AccountKey): string {
  switch (key.type) {
    case 'user_available':
      return `user:${key.owner}:available`;
    case 'user_held':
      return `user:${key.owner}:held`;
    case 'user_pending':
      return `user:${key.owner}:pending`;
    case 'user_withdrawing':
      return `user:${key.owner}:withdrawing`;
    case 'platform_fee':
      return 'platform:fees';
    case 'platform_expense':
      return 'platform:provider_fees';
    case 'provider_clearing':
      return `provider:${key.owner}:clearing`;
    case 'provider_settlement':
      return `provider:${key.owner}:settlement`;
    case 'platform_treasury':
      return 'platform:treasury';
  }
}

/** Accounts that mirror money outside the platform may go negative. */
export function allowsNegative(type: AccountType): boolean {
  return (
    type === 'provider_clearing' ||
    type === 'provider_settlement' ||
    type === 'platform_expense' ||
    type === 'platform_treasury'
  );
}

/** Account types owned by a provider (the owner is the provider name). */
export function isProviderAccount(type: AccountType): boolean {
  return type === 'provider_clearing' || type === 'provider_settlement';
}

/**
 * Merges legs on the same account and drops zero legs, then checks the posting is a valid
 * double entry: at least two accounts, integer amounts, and a zero sum. Returns the
 * normalised legs (sorted by account ref, so lock order is deterministic).
 */
export function normalisePosting(req: PostingRequest): Leg[] {
  if (!CURRENCY_RE.test(req.currency)) throw new LedgerRuleError('currency must be ISO 4217');
  if (!req.idempotencyKey) throw new LedgerRuleError('idempotency key required');
  const merged = new Map<string, Leg>();
  for (const leg of req.legs) {
    if (!Number.isSafeInteger(leg.amountMinor)) {
      throw new LedgerRuleError('amounts must be integer minor units');
    }
    if (isUserAccount(leg.account.type) && !leg.account.owner) {
      throw new LedgerRuleError('user accounts need an owner');
    }
    const ref = accountRef(leg.account);
    const prev = merged.get(ref);
    merged.set(ref, {
      account: leg.account,
      amountMinor: (prev?.amountMinor ?? 0) + leg.amountMinor,
    });
  }
  const legs = [...merged.entries()]
    .filter(([, l]) => l.amountMinor !== 0)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, l]) => l);
  const sum = legs.reduce((s, l) => s + l.amountMinor, 0);
  if (sum !== 0) throw new LedgerRuleError(`posting does not balance (sum ${sum})`);
  if (legs.length === 1) throw new LedgerRuleError('a posting moves money between accounts');
  return legs;
}

/** Canonical hash of what a posting does, so a replay with different contents is refused. */
export function requestHash(req: PostingRequest, legs: Leg[]): string {
  const canonical = JSON.stringify({
    kind: req.kind,
    currency: req.currency,
    reference: req.reference ?? null,
    legs: legs.map((l) => [accountRef(l.account), l.amountMinor]),
  });
  return createHash('sha256').update(canonical).digest('hex');
}

/** The legs that undo a posting. */
export function reversalLegs(legs: Leg[]): Leg[] {
  return legs.map((l) => ({ account: l.account, amountMinor: -l.amountMinor }));
}

// ---------------------------------------------------------------- settlement plans

export interface HeldStake {
  userId: string;
  amountMinor: number;
}

/** Hold: the stake moves from the player's available balance to their held balance. */
export function holdLegs(userId: string, amountMinor: number): Leg[] {
  return [
    { account: { type: 'user_available', owner: userId }, amountMinor: -amountMinor },
    { account: { type: 'user_held', owner: userId }, amountMinor },
  ];
}

/** Refund: each held stake goes back to its owner's available balance. */
export function refundLegs(holds: HeldStake[]): Leg[] {
  return holds.flatMap((h) => [
    { account: { type: 'user_held', owner: h.userId }, amountMinor: -h.amountMinor },
    { account: { type: 'user_available', owner: h.userId }, amountMinor: h.amountMinor },
  ]);
}

/**
 * Fee in minor units for a pot, in basis points, rounded down (the player keeps the
 * remainder). 0 bps in Stage 1.
 */
export function feeFor(potMinor: number, feeBps: number): number {
  if (!Number.isInteger(feeBps) || feeBps < 0 || feeBps > 10_000) {
    throw new LedgerRuleError('fee must be 0–10000 basis points');
  }
  return Math.floor((potMinor * feeBps) / 10_000);
}

/**
 * Release (TA Stage 2 flow): every held stake leaves the held accounts; the winner gets the
 * pot minus the platform fee. A draw refunds instead (no fee).
 *
 * Sprint 18 (owner decision 2026-11-28): winnings land in `user_pending`, not available.
 * `payoutLegs` moves them to available once the dispute window closes, so an overturned
 * result is undone from pending and never needs a clawback.
 */
export function releaseLegs(holds: HeldStake[], winnerUserId: string, feeBps: number): Leg[] {
  if (!holds.some((h) => h.userId === winnerUserId)) {
    throw new LedgerRuleError('the winner must be one of the held players');
  }
  const pot = holds.reduce((s, h) => s + h.amountMinor, 0);
  const fee = feeFor(pot, feeBps);
  return [
    ...holds.map((h) => ({
      account: { type: 'user_held' as const, owner: h.userId },
      amountMinor: -h.amountMinor,
    })),
    { account: { type: 'user_pending', owner: winnerUserId }, amountMinor: pot - fee },
    { account: { type: 'platform_fee' }, amountMinor: fee },
  ];
}

/** The winner's share of a release: what `releaseLegs` credits to pending. */
export function winningsOf(holds: HeldStake[], feeBps: number): number {
  const pot = holds.reduce((s, h) => s + h.amountMinor, 0);
  return pot - feeFor(pot, feeBps);
}

/** Payout: winnings leave pending for the available balance (dispute window closed). */
export function payoutLegs(userId: string, amountMinor: number): Leg[] {
  return [
    { account: { type: 'user_pending', owner: userId }, amountMinor: -amountMinor },
    { account: { type: 'user_available', owner: userId }, amountMinor },
  ];
}

/** Withdrawal request: available → withdrawing, until the provider pays or fails. */
export function withdrawalRequestLegs(userId: string, amountMinor: number): Leg[] {
  return [
    { account: { type: 'user_available', owner: userId }, amountMinor: -amountMinor },
    { account: { type: 'user_withdrawing', owner: userId }, amountMinor },
  ];
}

/** Withdrawal paid: the money leaves the platform through the provider's clearing account. */
export function withdrawalPaidLegs(userId: string, provider: string, amountMinor: number): Leg[] {
  return [
    { account: { type: 'user_withdrawing', owner: userId }, amountMinor: -amountMinor },
    { account: { type: 'provider_clearing', owner: provider }, amountMinor },
  ];
}

/** Withdrawal given up (rejected after request, or failed for good): back to available. */
export function withdrawalReturnLegs(userId: string, amountMinor: number): Leg[] {
  return [
    { account: { type: 'user_withdrawing', owner: userId }, amountMinor: -amountMinor },
    { account: { type: 'user_available', owner: userId }, amountMinor },
  ];
}

// ---------------------------------------------------------------- in-memory model

/** Applies postings to a balance map exactly as the service does, for property tests. */
export function applyPosting(
  balances: Map<string, number>,
  legs: Leg[],
): { ok: true } | { ok: false; reason: string } {
  const next = new Map(balances);
  for (const leg of legs) {
    const ref = accountRef(leg.account);
    const value = (next.get(ref) ?? 0) + leg.amountMinor;
    if (value < 0 && !allowsNegative(leg.account.type)) {
      return { ok: false, reason: `insufficient funds in ${ref}` };
    }
    next.set(ref, value);
  }
  for (const [k, v] of next) balances.set(k, v);
  return { ok: true };
}

/**
 * Sprint 23: a fee the provider kept (e.g. ₦35 on a transfer, a percentage on a deposit).
 * The money left the provider's balance without passing through any player account, so it
 * is booked as a platform cost against the provider's clearing account.
 */
export function providerFeeLegs(
  provider: string,
  feeMinor: number,
  /** Deposit fees come out of money still waiting for settlement, when the provider settles later. */
  from: 'provider_clearing' | 'provider_settlement' = 'provider_clearing',
): Leg[] {
  return [
    { account: { type: 'platform_expense' }, amountMinor: -feeMinor },
    { account: { type: from, owner: provider }, amountMinor: feeMinor },
  ];
}

/**
 * Money arrived at the provider for a player. A provider that settles collections later
 * books it as waiting for settlement; one that credits its wallet at once, to clearing.
 */
export function depositLegs(
  provider: string,
  userId: string,
  amountMinor: number,
  into: 'provider_clearing' | 'provider_settlement',
): Leg[] {
  return [
    { account: { type: into, owner: provider }, amountMinor: -amountMinor },
    { account: { type: 'user_available', owner: userId }, amountMinor },
  ];
}

/**
 * The provider settled collections (net of its fees): they leave "waiting for settlement"
 * for its wallet, or for the platform's bank.
 */
export function settlementLegs(
  provider: string,
  amountMinor: number,
  destination: 'wallet' | 'bank',
): Leg[] {
  return [
    { account: { type: 'provider_settlement', owner: provider }, amountMinor },
    destination === 'wallet'
      ? { account: { type: 'provider_clearing', owner: provider }, amountMinor: -amountMinor }
      : { account: { type: 'platform_treasury' }, amountMinor: -amountMinor },
  ];
}

/**
 * The platform moved its own money between its bank and the provider wallet: 'in' funds
 * the wallet (e.g. so withdrawals can be paid), 'out' sweeps it (e.g. fees earned).
 */
export function treasuryTransferLegs(
  provider: string,
  amountMinor: number,
  direction: 'in' | 'out',
): Leg[] {
  const toWallet = direction === 'in' ? amountMinor : -amountMinor;
  return [
    { account: { type: 'provider_clearing', owner: provider }, amountMinor: -toWallet },
    { account: { type: 'platform_treasury' }, amountMinor: toWallet },
  ];
}
