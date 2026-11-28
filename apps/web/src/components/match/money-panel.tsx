'use client';

import Link from 'next/link';
import type { MatchView } from '@raise/api-client';
import { StatusChip } from '@/components/ui';
import { formatMinor } from '@/lib/money';

const fmtWhen = (iso: string) =>
  new Date(iso).toLocaleString('en-GB', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'Africa/Lagos',
  });

/**
 * Sprint 21: the money on a staked match (UX Flow 4: "From Stage 2, the stake is held and
 * shown as held"; Flow 5: "the payout after fees"). Nothing renders for free matches.
 */
export function MoneyPanel({ view }: { view: MatchView }) {
  const m = view.money;
  if (!m) return null;
  const f = (minor: number) => formatMinor(minor, m.currency);

  let status: { label: string; variant: 'accent' | 'win' | 'muted' | 'dispute' } | null = null;
  let line: string | null = null;
  if (m.payout?.status === 'pending') {
    status = { label: 'Winnings pending', variant: 'accent' };
    line = `${f(m.payout.amountMinor)} is yours. You can withdraw it from ${fmtWhen(m.payout.releaseAfter)}, once the dispute window closes.`;
  } else if (m.payout?.status === 'paid') {
    status = { label: 'Winnings in wallet', variant: 'win' };
    line = `${f(m.payout.amountMinor)} has been added to your available balance.`;
  } else if (m.payout?.status === 'cancelled') {
    status = { label: 'Result changed', variant: 'dispute' };
    line = 'A ruling changed the result, so these winnings were moved.';
  } else if (m.viewerStake === 'refunded') {
    status = { label: 'Stake returned', variant: 'muted' };
    line = `Your ${f(m.stakeMinor)} stake is back in your wallet.`;
  } else if (m.viewerStake === 'released') {
    status = { label: 'Settled', variant: 'muted' };
    line = 'The match is settled.';
  } else if (m.viewerStake === 'held') {
    status = { label: 'Stake held', variant: 'accent' };
    line = `Your ${f(m.stakeMinor)} stake is held until the result is confirmed.`;
  }

  return (
    <section aria-label="Stake" className="surface-card space-y-3 rounded-card p-4">
      <div className="flex items-center justify-between gap-2">
        <h2 className="eyebrow">Stake</h2>
        {status ? <StatusChip label={status.label} variant={status.variant} /> : null}
      </div>
      <dl className="grid grid-cols-2 gap-2 text-body-sm">
        <dt className="text-fg-muted">Each player</dt>
        <dd className="text-right tabular text-fg">{f(m.stakeMinor)}</dd>
        <dt className="text-fg-muted">Platform fee</dt>
        <dd className="text-right tabular text-fg">{f(m.feeMinor)}</dd>
        <dt className="text-fg-muted">Winner receives</dt>
        <dd className="text-right font-semibold tabular text-fg">{f(m.winningsMinor)}</dd>
      </dl>
      {line ? <p className="text-body-sm text-fg">{line}</p> : null}
      {m.payout || m.viewerStake === 'refunded' ? (
        <Link href="/wallet" className="text-body-sm text-accent hover:underline">
          Open wallet
        </Link>
      ) : null}
    </section>
  );
}
