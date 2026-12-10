import { apiFetch } from './fetch';

/**
 * Stage 2 wallet (Sprints 18–19). Player routes answer 404 until `wallet_ui` is on for the
 * player's state; admin routes need an admin role, staff MFA, and a fresh code (step-up)
 * for decisions that move money or change fees. Money is integer minor units + currency.
 */

export type WalletBucket = 'available' | 'held' | 'pending' | 'withdrawing';

export interface WalletSummary {
  currency: string;
  availableMinor: number;
  heldMinor: number;
  pendingMinor: number;
  withdrawingMinor: number;
  pendingPayouts: Array<{ id: string; matchId: string; amountMinor: number; releaseAfter: string }>;
}

export interface WalletHistoryItem {
  id: string;
  at: string;
  kind: string;
  bucket: WalletBucket;
  amountMinor: number;
  reference: { type: string; id: string } | null;
}

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

export interface DepositAccount {
  provider: string;
  currency: string;
  bankName: string;
  accountNumber: string;
  accountName: string;
  /** Every bank to pay into, the primary first. */
  accounts: Array<{ bankName: string; accountNumber: string }>;
  /** Test environment: real transfers cannot arrive. */
  testMode: boolean;
}

export type NameMatch = 'match' | 'mismatch' | 'unknown';

export interface BankAccount {
  id: string;
  bankCode: string;
  bankName: string | null;
  accountLast4: string;
  accountName: string;
  nameMatch: NameMatch;
  usableAfter: string;
  createdAt: string;
}

export type WithdrawalStatus =
  'requested' | 'review' | 'approved' | 'processing' | 'paid' | 'failed' | 'rejected' | 'reversed';

export interface Withdrawal {
  id: string;
  status: WithdrawalStatus;
  currency: string;
  amountMinor: number;
  destination: { id: string; bankName: string | null; accountLast4: string };
  failureReason: string | null;
  createdAt: string;
  paidAt: string | null;
}

export interface AdminWithdrawalRow extends Withdrawal {
  userId: string;
  reviewReasons: string[];
  /** The provider holds the transfer until an admin enters its emailed code. */
  awaitingAuthorization: boolean;
}

export interface WithdrawalLimitRule {
  id?: string;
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
  version?: number;
}

export interface AdminWithdrawalDetail extends Withdrawal {
  reviewReasons: Array<{ code: string; label: string }>;
  needsSecondApprover: boolean;
  approvedById: string | null;
  secondApprovedById: string | null;
  decidedById: string | null;
  decisionNote: string | null;
  attempts: number;
  providerReference: string | null;
  /** The provider holds the transfer until an admin enters its emailed code. */
  awaitingAuthorization: boolean;
  player: {
    id: string;
    displayName: string | null;
    identityTier: string;
    kycStatus: string;
    ageVerificationStatus: string;
    verifiedName: string | null;
  };
  bankAccount: {
    bankCode: string;
    bankName: string | null;
    accountLast4: string;
    accountName: string;
    nameMatch: NameMatch;
    addedAt: string;
  };
  checks: {
    openDispute: boolean;
    sanction: { id: string; type: string; step: number | null; endsAt: string | null } | null;
    fraudLimited: boolean;
    usedTodayMinor: number;
    usedThisMonthMinor: number;
    limits: WithdrawalLimitRule | null;
  };
}

export interface StakeBand {
  label: string;
  minMinor: number;
  maxMinor: number;
}

export interface FeeSchedule {
  id: string;
  version: number;
  currency: string;
  params: {
    feeBps?: number | null;
    payoutHoldHours?: number;
    stakeBands?: StakeBand[];
    status?: string;
  };
  active: boolean;
  createdAt?: string;
}

export interface StakeLimitRule {
  id: string;
  scope: 'tier' | 'restriction';
  key: string;
  currency: string;
  maxStakeMinor: number;
  version: number;
}

const qs = (params: Record<string, string | number | undefined | null>) => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(params))
    if (v !== undefined && v !== null && v !== '') p.set(k, String(v));
  const s = p.toString();
  return s ? `?${s}` : '';
};
const send = <T>(method: 'POST' | 'PUT' | 'DELETE', path: string, body?: unknown) =>
  apiFetch<T>(path, { method, body: body === undefined ? undefined : JSON.stringify(body) });

export interface StakingInfo {
  currency: string;
  enabled: boolean;
  /** Why staking is closed for this player right now. */
  reason:
    'self_excluded' | 'not_available' | 'fees_not_set' | 'restricted' | 'verify_identity' | null;
  capMinor: number;
  availableMinor: number;
  identityTier: string;
  feeBps: number | null;
  payoutHoldHours: number;
  stakeBands: StakeBand[];
  limits: Array<{ period: 'daily' | 'weekly' | 'monthly'; limitMinor: number; usedMinor: number }>;
}

export interface ReconciliationReport {
  ok: boolean;
  checkedAt: string;
  issues: Array<{ kind: string } & Record<string, unknown>>;
}

export interface UnmatchedDeposit {
  id: string;
  provider: string;
  eventId: string;
  receivedAt: string;
  amountMinor: number | null;
  currency: string | null;
  channelReference: string | null;
}

export const walletApi = {
  staking: (currency = 'NGN') => apiFetch<StakingInfo>(`/me/wallet/staking${qs({ currency })}`),
  summary: (currency = 'NGN') => apiFetch<WalletSummary>(`/me/wallet${qs({ currency })}`),
  history: (q: { currency?: string; cursor?: string; limit?: number } = {}) =>
    apiFetch<Page<WalletHistoryItem>>(`/me/wallet/history${qs(q)}`),
  depositAccount: (currency = 'NGN') =>
    send<DepositAccount>('POST', `/me/wallet/deposit-account${qs({ currency })}`),
  /** Sprint 22: banks for the add-account form, from the player's wallet provider. */
  banks: () => apiFetch<Array<{ code: string; name: string }>>('/me/wallet/banks'),
  bankAccounts: () => apiFetch<BankAccount[]>('/me/wallet/bank-accounts'),
  addBankAccount: (body: { bankCode: string; accountNumber: string }) =>
    send<BankAccount>('POST', '/me/wallet/bank-accounts', body),
  removeBankAccount: (id: string) => send<void>('DELETE', `/me/wallet/bank-accounts/${id}`),
  withdrawals: (q: { cursor?: string; limit?: number } = {}) =>
    apiFetch<Page<Withdrawal>>(`/me/wallet/withdrawals${qs(q)}`),
  withdraw: (body: {
    destinationId: string;
    amountMinor: number;
    currency: string;
    idempotencyKey: string;
  }) => send<Withdrawal>('POST', '/me/wallet/withdrawals', body),
};

export const adminWalletApi = {
  withdrawals: (q: { status?: WithdrawalStatus; cursor?: string; limit?: number } = {}) =>
    apiFetch<Page<AdminWithdrawalRow>>(`/admin/wallet/withdrawals${qs(q)}`),
  withdrawal: (id: string) => apiFetch<AdminWithdrawalDetail>(`/admin/wallet/withdrawals/${id}`),
  approve: (id: string, note?: string) =>
    send<Withdrawal>('POST', `/admin/wallet/withdrawals/${id}/approve`, { note }),
  reject: (id: string, reason: string) =>
    send<Withdrawal>('POST', `/admin/wallet/withdrawals/${id}/reject`, { reason }),
  retry: (id: string) => send<Withdrawal>('POST', `/admin/wallet/withdrawals/${id}/retry`),
  giveUp: (id: string, reason: string) =>
    send<Withdrawal>('POST', `/admin/wallet/withdrawals/${id}/give-up`, { reason }),
  /** Two-factor approval: the code the payment provider emailed for a held transfer. */
  authorize: (id: string, code: string) =>
    send<Withdrawal>('POST', `/admin/wallet/withdrawals/${id}/authorize`, { code }),
  resendCode: (id: string) => send<void>('POST', `/admin/wallet/withdrawals/${id}/resend-code`),

  feeSchedules: () => apiFetch<FeeSchedule[]>('/admin/wallet/fee-schedules'),
  createFeeSchedule: (body: {
    currency: string;
    feeBps: number;
    payoutHoldHours: number;
    stakeBands: StakeBand[];
  }) => send<FeeSchedule>('POST', '/admin/wallet/fee-schedules', body),
  activateFeeSchedule: (id: string) =>
    send<FeeSchedule>('POST', `/admin/wallet/fee-schedules/${id}/activate`),

  stakeLimits: () => apiFetch<StakeLimitRule[]>('/admin/wallet/stake-limits'),
  setStakeLimit: (body: Omit<StakeLimitRule, 'id' | 'version'>) =>
    send<StakeLimitRule>('PUT', '/admin/wallet/stake-limits', body),

  withdrawalLimits: () => apiFetch<WithdrawalLimitRule[]>('/admin/wallet/withdrawal-limits'),
  setWithdrawalLimit: (body: Omit<WithdrawalLimitRule, 'id' | 'version'>) =>
    send<WithdrawalLimitRule>('PUT', '/admin/wallet/withdrawal-limits', body),

  /** Sprint 23: reconciliation on demand, and money that matched no deposit account. */
  reconciliation: () => apiFetch<ReconciliationReport>('/admin/wallet/reconciliation'),
  /** Money the platform moved by hand between its bank and a provider wallet. */
  recordWalletTransfer: (body: {
    provider: string;
    currency: string;
    direction: 'in' | 'out';
    amountMinor: number;
    bankReference: string;
    note: string;
  }) =>
    send<{ transactionId: string; replayed: boolean }>(
      'POST',
      '/admin/wallet/wallet-transfers',
      body,
    ),
  unmatchedDeposits: () => apiFetch<UnmatchedDeposit[]>('/admin/wallet/unmatched-deposits'),
  assignUnmatched: (id: string, userId: string, note: string) =>
    send<{ status: string }>('POST', `/admin/wallet/unmatched-deposits/${id}/assign`, {
      userId,
      note,
    }),

  /**
   * Staging: credit a player as if they had paid into their deposit account. The server
   * refuses unless the wallet runs in test mode (mock or provider sandbox).
   */
  simulateDeposit: (body: {
    userId: string;
    amountMinor: number;
    currency?: string;
    note?: string;
  }) =>
    send<{ status: string; provider: string; reference: string }>(
      'POST',
      '/admin/wallet/simulated-deposits',
      body,
    ),

  userWallet: (id: string, q: { currency?: string; cursor?: string; limit?: number } = {}) =>
    apiFetch<{ summary: WalletSummary; history: Page<WalletHistoryItem> }>(
      `/admin/wallet/users/${id}${qs(q)}`,
    ),
};

// ---------------------------------------------------------------- Sprint 20

export interface KycStatus {
  identityTier: string;
  kycStatus: 'none' | 'pending' | 'verified' | 'rejected';
  ageVerificationStatus: 'pending' | 'verified' | 'rejected';
  verifiedName: string | null;
  session: {
    level: 'tier2' | 'tier3';
    status: 'started' | 'verified' | 'rejected';
    url: string | null;
    createdAt: string;
  } | null;
}

export type LimitPeriods = { daily: number | null; weekly: number | null; monthly: number | null };

export interface LimitsView {
  currency: string;
  /** Stake limits. */
  limits: LimitPeriods;
  pending: Partial<LimitPeriods> | null;
  pendingEffectiveAt: string | null;
  selfExcludedUntil: string | null;
  stakeUsed: Partial<Record<keyof LimitPeriods, number>>;
  deposit: {
    limits: LimitPeriods;
    pending: Partial<LimitPeriods> | null;
    pendingEffectiveAt: string | null;
    used: Partial<Record<keyof LimitPeriods, number>>;
  };
}

/** Identity checks (404 until `wallet_ui` is on for the player's state). */
export const kycApi = {
  status: () => apiFetch<KycStatus>('/me/kyc'),
  start: (level: 'tier2' | 'tier3' = 'tier2') => send<KycStatus>('POST', '/me/kyc', { level }),
  /** Sprint 23: an immediate BVN/NIN check (Monnify). `reason` explains a failed check. */
  verify: (body: {
    idType: 'bvn' | 'nin';
    idNumber: string;
    firstName: string;
    lastName: string;
    dateOfBirth: string;
    level?: 'tier2' | 'tier3';
  }) => send<KycStatus & { reason: string | null }>('POST', '/me/kyc/verify', body),
};

/** Responsible-gaming limits (404 until `responsible_gaming_settings` is on). */
export const limitsApi = {
  get: (currency = 'NGN') => apiFetch<LimitsView>(`/me/limits${qs({ currency })}`),
  update: (body: {
    limits?: Partial<LimitPeriods>;
    depositLimits?: Partial<LimitPeriods>;
    selfExcludeDays?: number;
  }) => send<LimitsView>('PUT', '/me/limits', body),
};
