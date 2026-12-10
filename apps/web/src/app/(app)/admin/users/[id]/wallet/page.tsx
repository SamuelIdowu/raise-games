'use client';

import { Suspense, useState } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { adminWalletApi, type WalletHistoryItem } from '@raise/api-client';
import {
  Button,
  EmptyState,
  Icon,
  Input,
  SkeletonCard,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeaderCell,
  TableRow,
  useToast,
} from '@/components/ui';
import {
  AdminHeader,
  LoadState,
  Pager,
  fmt,
  useAdminData,
  useStepUp,
} from '@/features/admin/admin-kit';
import { formatMinor, parseMajorToMinor } from '@/lib/money';

const KIND_LABEL: Record<string, string> = {
  deposit: 'Deposit',
  hold: 'Stake held',
  release: 'Match settled',
  refund: 'Stake returned',
  payout: 'Winnings released',
  withdrawal_request: 'Withdrawal requested',
  withdrawal: 'Withdrawal paid',
  withdrawal_return: 'Withdrawal returned',
  reversal: 'Reversal',
  adjustment: 'Adjustment',
};

const BUCKET_LABEL: Record<string, string> = {
  available: 'Available',
  held: 'Held in matches',
  pending: 'Pending winnings',
  withdrawing: 'Being withdrawn',
};

/** Sprint 19: one player's balances and ledger postings, newest first (admins only). */
export default function AdminUserWalletPage() {
  return (
    <Suspense fallback={<SkeletonCard />}>
      <UserWallet />
    </Suspense>
  );
}

function UserWallet() {
  const { id } = useParams<{ id: string }>();
  const [extra, setExtra] = useState<WalletHistoryItem[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const { data, error, reload } = useAdminData(async () => {
    const r = await adminWalletApi.userWallet(id, { limit: 50 });
    setExtra([]);
    setCursor(r.history.nextCursor);
    return r;
  }, [id]);

  const more = async () => {
    if (!cursor) return;
    setBusy(true);
    try {
      const r = await adminWalletApi.userWallet(id, { cursor, limit: 50 });
      setExtra((e) => [...e, ...r.history.items]);
      setCursor(r.history.nextCursor);
    } finally {
      setBusy(false);
    }
  };

  if (!data) return <LoadState error={error} loading={!error} onRetry={reload} />;
  const s = data.summary;
  const items = [...data.history.items, ...extra];
  return (
    <div className="flex flex-col gap-6">
      <Link
        href={`/admin/users/${id}`}
        className="inline-flex w-fit items-center gap-1 text-body-sm text-accent hover:underline"
      >
        <Icon name="chevron-left" size={16} /> Player
      </Link>
      <AdminHeader title="Wallet ledger" />
      <dl className="grid grid-cols-2 gap-3 text-body-sm md:grid-cols-4">
        {(
          [
            ['Available', s.availableMinor],
            ['Held in matches', s.heldMinor],
            ['Pending winnings', s.pendingMinor],
            ['Being withdrawn', s.withdrawingMinor],
          ] as const
        ).map(([label, v]) => (
          <div key={label} className="surface-card rounded-card p-3">
            <dt className="label-caps text-fg-muted">{label}</dt>
            <dd className="font-display text-h3 tabular text-fg">{formatMinor(v, s.currency)}</dd>
          </div>
        ))}
      </dl>
      <SimulateDeposit userId={id} currency={s.currency} onDone={reload} />
      {s.pendingPayouts.length > 0 ? (
        <p className="text-body-sm text-fg-muted">
          Next winnings release: {formatMinor(s.pendingPayouts[0]!.amountMinor, s.currency)} at{' '}
          {fmt(s.pendingPayouts[0]!.releaseAfter)}
          {s.pendingPayouts.length > 1 ? ` (+${s.pendingPayouts.length - 1} more)` : ''}.
        </p>
      ) : null}
      {items.length === 0 ? (
        <EmptyState
          icon="info"
          title="No postings"
          description="This player has not moved money yet."
        />
      ) : (
        <Table aria-label="Ledger postings">
          <TableHead>
            <TableHeaderCell>When</TableHeaderCell>
            <TableHeaderCell>What</TableHeaderCell>
            <TableHeaderCell>Balance</TableHeaderCell>
            <TableHeaderCell className="text-right">Amount</TableHeaderCell>
            <TableHeaderCell>Reference</TableHeaderCell>
          </TableHead>
          <TableBody>
            {items.map((i) => (
              <TableRow key={i.id}>
                <TableCell>{fmt(i.at)}</TableCell>
                <TableCell>{KIND_LABEL[i.kind] ?? i.kind}</TableCell>
                <TableCell>{BUCKET_LABEL[i.bucket] ?? i.bucket}</TableCell>
                <TableCell
                  className={`text-right tabular ${i.amountMinor < 0 ? 'text-danger' : 'text-success'}`}
                >
                  {i.amountMinor > 0 ? '+' : ''}
                  {formatMinor(i.amountMinor, s.currency)}
                </TableCell>
                <TableCell className="font-mono text-caption">
                  {i.reference ? (
                    i.reference.type === 'match' ? (
                      <Link href={`/admin/matches/${i.reference.id}`} className="hover:underline">
                        match ··{i.reference.id.slice(-6)}
                      </Link>
                    ) : i.reference.type === 'withdrawal' ? (
                      <Link
                        href={`/admin/withdrawals/${i.reference.id}`}
                        className="hover:underline"
                      >
                        withdrawal ··{i.reference.id.slice(-6)}
                      </Link>
                    ) : (
                      `${i.reference.type} ··${i.reference.id.slice(-6)}`
                    )
                  ) : (
                    '—'
                  )}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
      <Pager hasMore={Boolean(cursor)} onMore={() => void more()} busy={busy} />
    </div>
  );
}

/**
 * Staging only (the server refuses on a live provider): credit this player as if they had
 * paid into their deposit account, through the real deposit callback path. Stands in for
 * Monnify's sandbox bank simulator, which Cloudflare blocks.
 */
function SimulateDeposit({
  userId,
  currency,
  onDone,
}: {
  userId: string;
  currency: string;
  onDone: () => void;
}) {
  const { toast } = useToast();
  const withStepUp = useStepUp();
  const [amount, setAmount] = useState('');
  const [busy, setBusy] = useState(false);
  const minor = parseMajorToMinor(amount);
  const ready = minor !== null && minor >= 100 && minor <= 100_000_000;

  const run = async () => {
    if (!ready || minor === null) return;
    setBusy(true);
    try {
      const r = await withStepUp(() =>
        adminWalletApi.simulateDeposit({ userId, amountMinor: minor, currency }),
      );
      toast({
        title: r.status === 'applied' ? 'Test deposit credited' : `Test deposit: ${r.status}`,
        description: `${formatMinor(minor, currency)} via ${r.provider} (test mode).`,
        variant: r.status === 'applied' ? 'status' : 'error',
      });
      setAmount('');
      onDone();
    } catch (e) {
      toast({
        title: 'Could not simulate the deposit',
        description: e instanceof Error ? e.message : undefined,
        variant: 'error',
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <section
      aria-labelledby="simulate-deposit"
      className="flex flex-col gap-3 surface-card rounded-card p-4"
    >
      <div>
        <h2 id="simulate-deposit" className="eyebrow">
          Simulate a deposit (test mode only)
        </h2>
        <p className="mt-1 text-body-sm text-fg-muted">
          Credits this player as if they had sent a transfer to their deposit account, using the
          same callback the provider sends. Refused when the wallet is live. The player must have
          opened Add money once.
        </p>
      </div>
      <div className="flex flex-wrap items-end gap-3">
        <div className="w-48">
          <Input
            label="Amount (₦)"
            inputMode="decimal"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            helper="₦1 to ₦1,000,000"
          />
        </div>
        <Button loading={busy} disabled={!ready} onClick={() => void run()}>
          Credit {ready && minor !== null ? formatMinor(minor, currency) : ''}
        </Button>
      </div>
    </section>
  );
}
