'use client';

import { useEffect, useState } from 'react';
import { ApiError, walletApi, type StakeBand, type StakingInfo } from '@raise/api-client';

/**
 * Sprint 21: whether this player can stake, and on what terms. `null` means the wallet is
 * not open in their state (404), so every screen stays free-only, exactly as in Stage 1.
 */
export function useStaking(currency = 'NGN') {
  const [info, setInfo] = useState<StakingInfo | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let live = true;
    walletApi
      .staking(currency)
      .then((i) => live && setInfo(i))
      .catch((e: unknown) => {
        // 404: Stage 1 or the state is not open. Any other error: fail safe to free play.
        if (live && !(e instanceof ApiError && e.status === 404)) setInfo(null);
      })
      .finally(() => live && setLoaded(true));
    return () => {
      live = false;
    };
  }, [currency, tick]);
  return { info, loaded, reload: () => setTick((t) => t + 1) };
}

/**
 * What a stake means, the same arithmetic as the ledger (fee rounded down, the player
 * keeps the remainder). Both players stake the same amount.
 */
export function stakeTerms(stakeMinor: number, feeBps: number) {
  const potMinor = stakeMinor * 2;
  const feeMinor = Math.floor((potMinor * feeBps) / 10_000);
  return { potMinor, feeMinor, winningsMinor: potMinor - feeMinor };
}

/** The band a stake falls in, if any. */
export function bandFor(stakeMinor: number, bands: StakeBand[]): StakeBand | null {
  return bands.find((b) => stakeMinor >= b.minMinor && stakeMinor <= b.maxMinor) ?? null;
}

/** Copy for each reason staking is closed (ADR 0003: plain, never "win big"). */
export const STAKING_CLOSED_COPY: Record<NonNullable<StakingInfo['reason']>, string> = {
  verify_identity: 'Verify your identity to stake money on challenges.',
  not_available: 'Staked challenges are not open in your state yet. Challenges are free.',
  fees_not_set: 'Staked challenges are not open yet. Challenges are free.',
  self_excluded: 'You are on a break, so stakes are paused. Free challenges stay open.',
  restricted: 'Stakes are paused on your account. Free challenges stay open.',
};
