'use client';

import { createContext, useCallback, useContext, useRef, useState, type ReactNode } from 'react';
import Link from 'next/link';
import type { ChallengeCard } from '@raise/api-client';
import { Banner, Button, Sheet } from '@/components/ui';
import { formatMinor } from '@/lib/money';
import { stakeTerms, useStaking } from '@/lib/staking';

/** ADR 0003 §4 thresholds (the API enforces them; the UI explains them). */
const GAP_WARN = 200;
const GAP_BLOCK = 400;

type Confirm = (c: ChallengeCard) => Promise<{ confirmRatingGap?: boolean } | null>;

const StakeConfirmContext = createContext<Confirm | null>(null);

/**
 * Sprint 21: before accepting a staked challenge, state the amounts and fee (ADR 0003 §4:
 * "You are staking ₦X. Platform fee ₦Y. If you win, you receive ₦Z.") and the rating gap.
 * Free challenges skip it. Resolves to the accept options, or null if the player backs out.
 */
export function useStakeConfirm(): Confirm {
  return useContext(StakeConfirmContext) ?? (async () => ({}));
}

export function StakeConfirmProvider({ children }: { children: ReactNode }) {
  const { info } = useStaking();
  const [challenge, setChallenge] = useState<ChallengeCard | null>(null);
  const resolver = useRef<((v: { confirmRatingGap?: boolean } | null) => void) | null>(null);

  const confirm = useCallback<Confirm>(async (c) => {
    if (c.stake.amountMinor <= 0) return {};
    return new Promise((resolve) => {
      resolver.current = resolve;
      setChallenge(c);
    });
  }, []);

  const finish = (value: { confirmRatingGap?: boolean } | null) => {
    resolver.current?.(value);
    resolver.current = null;
    setChallenge(null);
  };

  const c = challenge;
  const gap = c?.ratingGap ?? null;
  const blocked = gap !== null && gap >= GAP_BLOCK;
  const warn = gap !== null && gap >= GAP_WARN && !blocked;
  const terms = c ? stakeTerms(c.stake.amountMinor, info?.feeBps ?? 0) : null;
  const short = c && info ? info.availableMinor < c.stake.amountMinor : false;
  const stronger = c && gap !== null ? expectedForStronger(gap) : null;

  return (
    <StakeConfirmContext.Provider value={confirm}>
      {children}
      <Sheet
        open={Boolean(c)}
        onClose={() => finish(null)}
        title="Stake on this challenge?"
        footer={
          <div className="flex gap-2">
            <Button variant="ghost" fullWidth onClick={() => finish(null)}>
              Back
            </Button>
            {!blocked && !short ? (
              <Button fullWidth onClick={() => finish({ confirmRatingGap: warn })}>
                {warn
                  ? 'Stake anyway'
                  : `Stake ${c ? formatMinor(c.stake.amountMinor, c.stake.currency) : ''}`}
              </Button>
            ) : null}
          </div>
        }
      >
        {c && terms ? (
          <div className="space-y-3 text-body-sm">
            <p className="text-body text-fg">
              You are staking {formatMinor(c.stake.amountMinor, c.stake.currency)}. Platform fee{' '}
              {formatMinor(terms.feeMinor, c.stake.currency)}. If you win, you receive{' '}
              {formatMinor(terms.winningsMinor, c.stake.currency)}.
            </p>
            <p className="text-fg-muted">
              Your stake is held when you accept. A draw, a cancelled match or a void ruling returns
              it.
              {info?.payoutHoldHours
                ? ` Winnings can be withdrawn ${info.payoutHoldHours} hours after the result.`
                : ''}
            </p>
            {blocked ? (
              <Banner variant="needs-action">
                The rating gap with {c.poster.username} is {gap}. Staked challenges are not allowed
                across a gap of 400 or more. Ask them for a free match instead.
              </Banner>
            ) : warn ? (
              <Banner variant="needs-action">
                The rating gap with {c.poster.username} is {gap}. At this gap the stronger player is
                expected to win about {stronger} of games.
              </Banner>
            ) : null}
            {short ? (
              <Banner variant="system">
                Your available balance is {formatMinor(info!.availableMinor, c.stake.currency)}.{' '}
                <Link href="/wallet" className="text-accent hover:underline">
                  Add money to your wallet
                </Link>{' '}
                to accept.
              </Banner>
            ) : null}
          </div>
        ) : null}
      </Sheet>
    </StakeConfirmContext.Provider>
  );
}

/** Elo expected score for the stronger player, as "3 in 4" style wording. */
function expectedForStronger(gap: number): string {
  const p = 1 / (1 + 10 ** (-gap / 400));
  return `${Math.round(p * 100)}%`;
}
