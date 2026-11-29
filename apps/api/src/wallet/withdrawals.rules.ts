/**
 * Sprint 19: withdrawal rules (ADR 0006 "Withdrawal" state machine). Pure, so the service
 * applies them inside a transaction and the unit tests cover every branch.
 *
 * Limits are data (`withdrawal_limit_rules`), never code. No active rule for the player's
 * tier and currency means no withdrawals (fail closed), like stake caps.
 */

export const WITHDRAWAL_STATUSES = [
  'requested',
  'review',
  'approved',
  'processing',
  'paid',
  'failed',
  'rejected',
  'reversed',
] as const;
export type WithdrawalStatus = (typeof WITHDRAWAL_STATUSES)[number];

/** Allowed moves. `failed → approved` is a retry with the same idempotency reference. */
const TRANSITIONS: Record<WithdrawalStatus, readonly WithdrawalStatus[]> = {
  requested: ['review', 'approved'],
  review: ['approved', 'rejected'],
  approved: ['processing'],
  processing: ['paid', 'failed'],
  failed: ['approved', 'reversed'],
  // Sprint 22: the provider returned a paid transfer's money (REVERSED_DISBURSEMENT).
  paid: ['reversed'],
  rejected: [],
  reversed: [],
};

export function canTransition(from: WithdrawalStatus, to: WithdrawalStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

/** Money is still on the platform (in `user_withdrawing`) and counts against limits. */
export const OPEN_WITHDRAWAL_STATUSES: readonly WithdrawalStatus[] = [
  'requested',
  'review',
  'approved',
  'processing',
  'failed',
];

/** Statuses that count toward daily and monthly limits (everything not given back). */
export const COUNTED_WITHDRAWAL_STATUSES: readonly WithdrawalStatus[] = [
  ...OPEN_WITHDRAWAL_STATUSES,
  'paid',
];

export type ReviewReason =
  | 'over_review_threshold'
  | 'open_dispute'
  | 'active_sanction'
  | 'fraud_signals'
  | 'name_mismatch'
  | 'name_unverified';

export const REVIEW_REASON_COPY: Record<ReviewReason, string> = {
  over_review_threshold: 'Amount is over the review threshold',
  open_dispute: 'Player has an open dispute',
  active_sanction: 'Player has an active sanction',
  fraud_signals: 'Player is auto-limited by fraud signals',
  name_mismatch: 'Bank account name does not match the verified identity',
  name_unverified: 'No verified identity name to compare with the bank account',
};

export interface WithdrawalRule {
  scope: 'tier' | 'default';
  key: string;
  currency: string;
  minMinor: number;
  maxPerRequestMinor: number;
  dailyMaxMinor: number;
  monthlyMaxMinor: number;
  reviewThresholdMinor: number;
  secondApproverThresholdMinor: number;
  destinationCooldownHours: number;
}

/** A rule for the player's tier beats the default row for the currency. */
export function pickWithdrawalRule(
  rules: WithdrawalRule[],
  tier: string,
  currency: string,
): WithdrawalRule | null {
  const forCurrency = rules.filter((r) => r.currency === currency);
  return (
    forCurrency.find((r) => r.scope === 'tier' && r.key === tier) ??
    forCurrency.find((r) => r.scope === 'default') ??
    null
  );
}

export type NameMatch = 'match' | 'mismatch' | 'unknown';

/**
 * Bank account name vs the KYC-verified name. Nigerian bank names come back upper-case,
 * often surname first and sometimes with a middle name, so order is ignored: a match
 * needs at least two name parts in common, or every part of a two-part name.
 */
export function compareNames(bankName: string | null, verifiedName: string | null): NameMatch {
  if (!bankName || !verifiedName) return 'unknown';
  const parts = (s: string) =>
    new Set(
      s
        .toUpperCase()
        .normalize('NFD')
        .replace(/[̀-ͯ]/g, '')
        .replace(/[^A-Z\s-]/g, ' ')
        .split(/[\s-]+/)
        .filter((p) => p.length >= 2),
    );
  const a = parts(bankName);
  const b = parts(verifiedName);
  if (a.size === 0 || b.size === 0) return 'unknown';
  const common = [...a].filter((p) => b.has(p)).length;
  return common >= Math.min(2, a.size, b.size) ? 'match' : 'mismatch';
}

export type WithdrawalDecision =
  | { ok: false; code: WithdrawalRefusal; message: string }
  | { ok: true; reviewReasons: ReviewReason[]; needsSecondApprover: boolean };

export type WithdrawalRefusal =
  | 'kyc_required'
  | 'withdrawals_unavailable'
  | 'below_minimum'
  | 'above_request_limit'
  | 'daily_limit'
  | 'monthly_limit'
  | 'destination_cooling';

export const KYC_TIERS_FOR_WITHDRAWAL = ['tier2_kyc', 'tier3_kyc_plus'];

/**
 * Whether a withdrawal may be requested, and whether it stops for a human. Order: identity,
 * rule exists, amount bounds, rolling limits, destination cooling-off; then review reasons.
 * The balance itself is checked by the ledger when the money moves.
 */
export function assessWithdrawal(input: {
  amountMinor: number;
  tier: string;
  rule: WithdrawalRule | null;
  usedTodayMinor: number;
  usedThisMonthMinor: number;
  destination: { usableAfter: Date; nameMatch: NameMatch };
  signals: { openDispute: boolean; activeSanction: boolean; fraudLimited: boolean };
  now: Date;
}): WithdrawalDecision {
  const { amountMinor: amt, rule } = input;
  if (!KYC_TIERS_FOR_WITHDRAWAL.includes(input.tier)) {
    return {
      ok: false,
      code: 'kyc_required',
      message: 'Verify your identity before you withdraw.',
    };
  }
  if (!rule) {
    return {
      ok: false,
      code: 'withdrawals_unavailable',
      message: 'Withdrawals are not available yet.',
    };
  }
  if (amt < rule.minMinor) {
    return { ok: false, code: 'below_minimum', message: 'That is below the minimum withdrawal.' };
  }
  if (amt > rule.maxPerRequestMinor) {
    return {
      ok: false,
      code: 'above_request_limit',
      message: 'That is above the most you can withdraw at once.',
    };
  }
  if (input.usedTodayMinor + amt > rule.dailyMaxMinor) {
    return {
      ok: false,
      code: 'daily_limit',
      message: 'That would pass your daily withdrawal limit.',
    };
  }
  if (input.usedThisMonthMinor + amt > rule.monthlyMaxMinor) {
    return {
      ok: false,
      code: 'monthly_limit',
      message: 'That would pass your monthly withdrawal limit.',
    };
  }
  if (input.destination.usableAfter > input.now) {
    return {
      ok: false,
      code: 'destination_cooling',
      message: 'A new bank account can be used once its waiting period ends.',
    };
  }

  const reasons: ReviewReason[] = [];
  if (amt >= rule.reviewThresholdMinor) reasons.push('over_review_threshold');
  if (input.signals.openDispute) reasons.push('open_dispute');
  if (input.signals.activeSanction) reasons.push('active_sanction');
  if (input.signals.fraudLimited) reasons.push('fraud_signals');
  if (input.destination.nameMatch === 'mismatch') reasons.push('name_mismatch');
  if (input.destination.nameMatch === 'unknown') reasons.push('name_unverified');
  return {
    ok: true,
    reviewReasons: reasons,
    needsSecondApprover: amt >= rule.secondApproverThresholdMinor,
  };
}

/** Start of the day and month in Lagos time, for rolling limit windows. */
export function limitWindows(now: Date): { dayStart: Date; monthStart: Date } {
  const LAGOS_OFFSET_MS = 3_600_000; // WAT, UTC+1, no daylight saving
  const local = new Date(now.getTime() + LAGOS_OFFSET_MS);
  const dayStart = new Date(
    Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()) - LAGOS_OFFSET_MS,
  );
  const monthStart = new Date(
    Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), 1) - LAGOS_OFFSET_MS,
  );
  return { dayStart, monthStart };
}
