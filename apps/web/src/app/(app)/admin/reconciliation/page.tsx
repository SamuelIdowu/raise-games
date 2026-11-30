'use client';

import { useState } from 'react';
import { adminWalletApi, type UnmatchedDeposit } from '@raise/api-client';
import {
  Banner,
  Button,
  EmptyState,
  Input,
  Sheet,
  StatusChip,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeaderCell,
  TableRow,
  useToast,
} from '@/components/ui';
import { AdminHeader, LoadState, fmt, useAdminData, useStepUp } from '@/features/admin/admin-kit';
import { formatMinor } from '@/lib/money';

const ISSUE_LABEL: Record<string, string> = {
  webhook_unposted: 'Callback marked applied but has no ledger posting',
  webhook_stuck: 'Callback unprocessed or failed',
  hold_unsettled: 'Stake still held after its match ended',
  hold_missing_transaction: 'Hold or settlement without its ledger posting',
  provider_balance_mismatch: 'Provider balance differs from our books',
  provider_unreachable: 'Could not read the provider balance',
};

/**
 * Sprint 23: money operations. The reconciliation report on demand (the same one the
 * nightly job runs), and deposits that arrived for no known account, which an admin can
 * assign to the right player after checking the bank details. Admins only.
 */
export default function ReconciliationPage() {
  const { toast } = useToast();
  const withStepUp = useStepUp();
  const report = useAdminData(() => adminWalletApi.reconciliation(), []);
  const unmatched = useAdminData(() => adminWalletApi.unmatchedDeposits(), []);
  const [assigning, setAssigning] = useState<UnmatchedDeposit | null>(null);
  const [userId, setUserId] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);

  const assign = async () => {
    if (!assigning) return;
    setBusy(true);
    try {
      await withStepUp(() =>
        adminWalletApi.assignUnmatched(assigning.id, userId.trim(), note.trim()),
      );
      toast({ title: 'Deposit credited to the player' });
      setAssigning(null);
      setUserId('');
      setNote('');
      unmatched.reload();
      report.reload();
    } catch (e) {
      toast({
        title: 'Could not assign',
        description: e instanceof Error ? e.message : undefined,
        variant: 'error',
      });
    } finally {
      setBusy(false);
    }
  };

  const r = report.data;
  return (
    <div className="flex flex-col gap-8">
      <AdminHeader title="Reconciliation">
        <Button variant="secondary" onClick={() => report.reload()}>
          Run again
        </Button>
      </AdminHeader>

      <section className="flex flex-col gap-3">
        <LoadState error={report.error} loading={!r && !report.error} onRetry={report.reload} />
        {r ? (
          r.ok ? (
            <Banner variant="system">
              Books agree with every provider and callback. Checked {fmt(r.checkedAt)}.
            </Banner>
          ) : (
            <>
              <Banner variant="needs-action">
                {r.issues.length} issue{r.issues.length === 1 ? '' : 's'} found. Checked{' '}
                {fmt(r.checkedAt)}.
              </Banner>
              <Table aria-label="Reconciliation issues">
                <TableHead>
                  <TableHeaderCell>Issue</TableHeaderCell>
                  <TableHeaderCell>Details</TableHeaderCell>
                </TableHead>
                <TableBody>
                  {r.issues.map((i, n) => (
                    <TableRow key={n}>
                      <TableCell>
                        <StatusChip label={ISSUE_LABEL[i.kind] ?? i.kind} variant="dispute" />
                      </TableCell>
                      <TableCell className="font-mono text-caption">
                        {i.kind === 'provider_balance_mismatch'
                          ? `${String(i.provider)} ${String(i.currency)}: books ${formatMinor(Number(i.ledgerMinor), String(i.currency))}, provider ${formatMinor(Number(i.providerMinor), String(i.currency))}`
                          : Object.entries(i)
                              .filter(([k]) => k !== 'kind')
                              .map(([k, v]) => `${k}=${String(v)}`)
                              .join(' ')}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </>
          )
        ) : null}
      </section>

      <section className="flex flex-col gap-3">
        <div>
          <h2 className="font-display text-h3 font-semibold text-fg">Unmatched deposits</h2>
          <p className="text-body-sm text-fg-muted">
            Money that arrived for no known deposit account. Check the sender with the provider,
            then credit the player it belongs to. Each one can be assigned once.
          </p>
        </div>
        <LoadState
          error={unmatched.error}
          loading={!unmatched.data && !unmatched.error}
          onRetry={unmatched.reload}
        />
        {unmatched.data && unmatched.data.length === 0 ? (
          <EmptyState
            icon="check"
            title="Nothing unmatched"
            description="Every deposit found its player."
          />
        ) : null}
        {unmatched.data && unmatched.data.length > 0 ? (
          <Table aria-label="Unmatched deposits">
            <TableHead>
              <TableHeaderCell>Received</TableHeaderCell>
              <TableHeaderCell>Provider</TableHeaderCell>
              <TableHeaderCell className="text-right">Amount</TableHeaderCell>
              <TableHeaderCell>Account reference</TableHeaderCell>
              <TableHeaderCell>
                <span className="sr-only">Actions</span>
              </TableHeaderCell>
            </TableHead>
            <TableBody>
              {unmatched.data.map((d) => (
                <TableRow key={d.id}>
                  <TableCell>{fmt(d.receivedAt)}</TableCell>
                  <TableCell>{d.provider}</TableCell>
                  <TableCell className="text-right tabular">
                    {d.amountMinor !== null ? formatMinor(d.amountMinor, d.currency ?? 'NGN') : '—'}
                  </TableCell>
                  <TableCell className="font-mono text-caption">
                    {d.channelReference ?? '—'}
                  </TableCell>
                  <TableCell className="text-right">
                    <Button size="sm" variant="secondary" onClick={() => setAssigning(d)}>
                      Assign
                    </Button>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        ) : null}
      </section>

      <Sheet
        open={Boolean(assigning)}
        onClose={() => setAssigning(null)}
        title="Assign deposit"
        footer={
          <Button
            loading={busy}
            disabled={!/^[0-9a-f-]{36}$/i.test(userId.trim()) || note.trim().length < 5}
            onClick={() => void assign()}
          >
            Credit{' '}
            {assigning?.amountMinor
              ? formatMinor(assigning.amountMinor, assigning.currency ?? 'NGN')
              : ''}
          </Button>
        }
      >
        <div className="flex flex-col gap-3">
          <Input
            label="Player id"
            value={userId}
            onChange={(e) => setUserId(e.target.value)}
            helper="From the player's page in the console."
          />
          <Input
            label="How you matched it (audit log)"
            value={note}
            maxLength={500}
            onChange={(e) => setNote(e.target.value)}
            helper="At least 5 characters, e.g. the sender name and narration."
          />
        </div>
      </Sheet>
    </div>
  );
}
