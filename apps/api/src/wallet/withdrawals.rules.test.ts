import { describe, expect, it } from 'vitest';
import {
  WITHDRAWAL_STATUSES,
  type WithdrawalRule,
  assessWithdrawal,
  canTransition,
  compareNames,
  limitWindows,
  pickWithdrawalRule,
} from './withdrawals.rules';

const rule: WithdrawalRule = {
  scope: 'default',
  key: 'default',
  currency: 'NGN',
  minMinor: 1_000,
  maxPerRequestMinor: 100_000,
  dailyMaxMinor: 150_000,
  monthlyMaxMinor: 500_000,
  reviewThresholdMinor: 50_000,
  secondApproverThresholdMinor: 90_000,
  destinationCooldownHours: 24,
};

const now = new Date('2026-11-28T12:00:00Z');
const base = {
  amountMinor: 10_000,
  tier: 'tier2_kyc',
  rule: rule as WithdrawalRule | null,
  usedTodayMinor: 0,
  usedThisMonthMinor: 0,
  destination: { usableAfter: new Date(now.getTime() - 1), nameMatch: 'match' as const },
  signals: { openDispute: false, activeSanction: false, fraudLimited: false },
  now,
};

describe('withdrawal state machine', () => {
  it('follows ADR 0006: review or auto-approve, then processing, then paid or failed', () => {
    expect(canTransition('requested', 'review')).toBe(true);
    expect(canTransition('requested', 'approved')).toBe(true);
    expect(canTransition('review', 'rejected')).toBe(true);
    expect(canTransition('approved', 'processing')).toBe(true);
    expect(canTransition('processing', 'paid')).toBe(true);
    expect(canTransition('failed', 'approved')).toBe(true); // retry
    expect(canTransition('failed', 'reversed')).toBe(true);
    // Never skip review or processing, never leave a final state.
    expect(canTransition('requested', 'processing')).toBe(false);
    expect(canTransition('review', 'processing')).toBe(false);
    expect(canTransition('processing', 'rejected')).toBe(false);
    for (const end of ['rejected', 'reversed'] as const) {
      for (const to of WITHDRAWAL_STATUSES) expect(canTransition(end, to)).toBe(false);
    }
    // Paid is final except for a provider reversal (Sprint 22).
    expect(WITHDRAWAL_STATUSES.filter((to) => canTransition('paid', to))).toEqual(['reversed']);
  });
});

describe('assessWithdrawal', () => {
  it('a small withdrawal by a verified player to a matching, settled account goes straight through', () => {
    expect(assessWithdrawal(base)).toEqual({
      ok: true,
      reviewReasons: [],
      needsSecondApprover: false,
    });
  });

  it('refuses without KYC, without a rule, outside the bounds, past limits or on a cooling account', () => {
    const code = (over: Partial<typeof base>) => {
      const d = assessWithdrawal({ ...base, ...over });
      return d.ok ? 'ok' : d.code;
    };
    expect(code({ tier: 'tier1_phone_verified' })).toBe('kyc_required');
    expect(code({ rule: null })).toBe('withdrawals_unavailable');
    expect(code({ amountMinor: 999 })).toBe('below_minimum');
    expect(code({ amountMinor: 100_001 })).toBe('above_request_limit');
    expect(code({ usedTodayMinor: 145_000 })).toBe('daily_limit');
    expect(code({ usedThisMonthMinor: 495_000 })).toBe('monthly_limit');
    expect(
      code({ destination: { usableAfter: new Date(now.getTime() + 1), nameMatch: 'match' } }),
    ).toBe('destination_cooling');
    expect(code({ amountMinor: 100_000, usedTodayMinor: 50_000 })).toBe('ok'); // exactly at limit
  });

  it('collects every review reason and flags a second approver above the high threshold', () => {
    const d = assessWithdrawal({
      ...base,
      amountMinor: 95_000,
      destination: { usableAfter: base.destination.usableAfter, nameMatch: 'mismatch' },
      signals: { openDispute: true, activeSanction: true, fraudLimited: true },
    });
    expect(d).toEqual({
      ok: true,
      reviewReasons: [
        'over_review_threshold',
        'open_dispute',
        'active_sanction',
        'fraud_signals',
        'name_mismatch',
      ],
      needsSecondApprover: true,
    });
    const unknown = assessWithdrawal({
      ...base,
      destination: { usableAfter: base.destination.usableAfter, nameMatch: 'unknown' },
    });
    expect(unknown.ok && unknown.reviewReasons).toEqual(['name_unverified']);
  });
});

describe('pickWithdrawalRule', () => {
  it('prefers the tier rule, falls back to the default, and fails closed', () => {
    const tier3 = { ...rule, scope: 'tier' as const, key: 'tier3_kyc_plus', maxPerRequestMinor: 1 };
    expect(pickWithdrawalRule([rule, tier3], 'tier3_kyc_plus', 'NGN')).toBe(tier3);
    expect(pickWithdrawalRule([rule, tier3], 'tier2_kyc', 'NGN')).toBe(rule);
    expect(pickWithdrawalRule([rule], 'tier2_kyc', 'USD')).toBeNull();
  });
});

describe('compareNames', () => {
  it('matches bank names regardless of order, case, accents and middle names', () => {
    expect(compareNames('OKAFOR CHIDI EMMANUEL', 'Chidi Okafor')).toBe('match');
    expect(compareNames('ADEBAYO-OGUNLESI TOLU', 'Tolu Adebayo Ogunlesi')).toBe('match');
    expect(compareNames('BÁNKÉ ADE', 'banke ade')).toBe('match');
    expect(compareNames('OKAFOR CHIDI', 'Chidi Eze')).toBe('mismatch');
    expect(compareNames('JOHN SMITH', null)).toBe('unknown');
    expect(compareNames(null, 'John Smith')).toBe('unknown');
  });
});

describe('limitWindows', () => {
  it('uses Lagos days and months (UTC+1)', () => {
    const w = limitWindows(new Date('2026-11-30T23:30:00Z')); // 00:30 on 1 Dec in Lagos
    expect(w.dayStart.toISOString()).toBe('2026-11-30T23:00:00.000Z');
    expect(w.monthStart.toISOString()).toBe('2026-11-30T23:00:00.000Z');
  });
});
