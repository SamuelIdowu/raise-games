'use client';

import { useState } from 'react';
import Link from 'next/link';
import { adminWalletApi, type AdminWithdrawalRow, type WithdrawalStatus } from '@raise/api-client';
import {
  EmptyState,
  Select,
  StatusChip,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeaderCell,
  TableRow,
} from '@/components/ui';
import { AdminHeader, LoadState, Pager, fmt, useAdminData } from '@/features/admin/admin-kit';
import { formatMinor } from '@/lib/money';
import { REASON_SHORT, WithdrawalStatusChip } from './withdrawal-kit';

const STATUS_OPTIONS: Array<{ value: WithdrawalStatus; label: string }> = [
  { value: 'review', label: 'Needs review' },
  { value: 'failed', label: 'Failed' },
  { value: 'processing', label: 'Processing' },
  { value: 'approved', label: 'Approved (not sent)' },
  { value: 'paid', label: 'Paid' },
  { value: 'rejected', label: 'Rejected' },
  { value: 'reversed', label: 'Returned' },
];

/**
 * Sprint 19: the withdrawal review queue (ADR 0006). Oldest first, so the longest wait is
 * at the top. Admins only; the API refuses moderators.
 */
export default function WithdrawalsPage() {
  const [status, setStatus] = useState<WithdrawalStatus>('review');
  const [extra, setExtra] = useState<AdminWithdrawalRow[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const { data, error, reload } = useAdminData(async () => {
    const page = await adminWalletApi.withdrawals({ status, limit: 25 });
    setExtra([]);
    setCursor(page.nextCursor);
    return page.items;
  }, [status]);

  const more = async () => {
    if (!cursor) return;
    setBusy(true);
    try {
      const page = await adminWalletApi.withdrawals({ status, cursor, limit: 25 });
      setExtra((e) => [...e, ...page.items]);
      setCursor(page.nextCursor);
    } finally {
      setBusy(false);
    }
  };

  const rows = data ? [...data, ...extra] : [];
  return (
    <div className="flex flex-col gap-4">
      <AdminHeader title="Withdrawals">
        <div className="w-56">
          <Select
            label="Status"
            value={status}
            onChange={(v) => setStatus(v as WithdrawalStatus)}
            options={STATUS_OPTIONS}
          />
        </div>
      </AdminHeader>
      <LoadState error={error} loading={!data && !error} onRetry={reload} />
      {data && rows.length === 0 ? (
        <EmptyState
          icon="check"
          title="Nothing here"
          description={
            status === 'review'
              ? 'No withdrawal is waiting for a decision.'
              : 'No withdrawals with this status.'
          }
        />
      ) : null}
      {rows.length > 0 ? (
        <Table aria-label="Withdrawals">
          <TableHead>
            <TableHeaderCell>Requested</TableHeaderCell>
            <TableHeaderCell>Player</TableHeaderCell>
            <TableHeaderCell className="text-right">Amount</TableHeaderCell>
            <TableHeaderCell>Bank account</TableHeaderCell>
            <TableHeaderCell>Why it stopped</TableHeaderCell>
            <TableHeaderCell>Status</TableHeaderCell>
          </TableHead>
          <TableBody>
            {rows.map((w) => (
              <TableRow key={w.id}>
                <TableCell>
                  <Link href={`/admin/withdrawals/${w.id}`} className="text-accent hover:underline">
                    {fmt(w.createdAt)}
                  </Link>
                </TableCell>
                <TableCell>
                  <Link
                    href={`/admin/users/${w.userId}`}
                    className="font-mono text-caption hover:underline"
                  >
                    {w.userId.slice(-8)}
                  </Link>
                </TableCell>
                <TableCell className="text-right tabular">
                  {formatMinor(w.amountMinor, w.currency)}
                </TableCell>
                <TableCell>
                  {w.destination.bankName ?? 'Bank'} ··{w.destination.accountLast4}
                </TableCell>
                <TableCell>
                  <div className="flex flex-wrap gap-1">
                    {w.reviewReasons.length === 0 ? (
                      <span className="text-fg-subtle">—</span>
                    ) : (
                      w.reviewReasons.map((r) => (
                        <StatusChip key={r} label={REASON_SHORT[r] ?? r} variant="dispute" />
                      ))
                    )}
                  </div>
                </TableCell>
                <TableCell>
                  <div className="flex flex-wrap gap-1">
                    <WithdrawalStatusChip status={w.status} />
                    {w.status === 'processing' && w.awaitingAuthorization ? (
                      <StatusChip label="Needs code" variant="dispute" />
                    ) : null}
                  </div>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      ) : null}
      <Pager hasMore={Boolean(cursor)} onMore={() => void more()} busy={busy} />
    </div>
  );
}
