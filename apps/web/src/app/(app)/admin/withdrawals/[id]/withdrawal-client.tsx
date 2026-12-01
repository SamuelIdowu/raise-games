'use client';

import { useState, type ReactNode } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { adminWalletApi } from '@raise/api-client';
import { Banner, Button, Icon, Input, Sheet, StatusChip, useToast } from '@/components/ui';
import { AdminHeader, LoadState, fmt, useAdminData, useStepUp } from '@/features/admin/admin-kit';
import { formatMinor } from '@/lib/money';
import { WithdrawalStatusChip } from '../withdrawal-kit';

type Dialog = null | 'approve' | 'reject' | 'give-up' | 'authorize';

/**
 * Sprint 19: one withdrawal with the ADR 0006 review checklist (identity, name match,
 * disputes, sanctions, limits) and the decisions its status allows. Money decisions ask
 * for a fresh authenticator code.
 */
export function WithdrawalDetailClient() {
  const { id } = useParams<{ id: string }>();
  const { toast } = useToast();
  const withStepUp = useStepUp();
  const { data: w, error, reload } = useAdminData(() => adminWalletApi.withdrawal(id), [id]);
  const [dialog, setDialog] = useState<Dialog>(null);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);

  if (!w) return <LoadState error={error} loading={!error} onRetry={reload} />;

  const run = async (fn: () => Promise<unknown>, ok: string) => {
    setBusy(true);
    try {
      await withStepUp(fn);
      toast({ title: ok });
      setDialog(null);
      setText('');
      reload();
    } catch (e) {
      toast({
        title: 'Action failed',
        description: e instanceof Error ? e.message : undefined,
        variant: 'error',
      });
    } finally {
      setBusy(false);
    }
  };

  const awaitingSecond = w.needsSecondApprover && Boolean(w.approvedById) && w.status === 'review';
  const limits = w.checks.limits;
  return (
    <div className="flex flex-col gap-6">
      <Link
        href="/admin/withdrawals"
        className="inline-flex w-fit items-center gap-1 text-body-sm text-accent hover:underline"
      >
        <Icon name="chevron-left" size={16} /> Withdrawals
      </Link>
      <AdminHeader title={`${formatMinor(w.amountMinor, w.currency)} withdrawal`}>
        {w.status === 'review' ? (
          <>
            <Button onClick={() => setDialog('approve')}>
              {awaitingSecond ? 'Give second approval' : 'Approve'}
            </Button>
            <Button variant="danger" onClick={() => setDialog('reject')}>
              Reject
            </Button>
          </>
        ) : null}
        {w.status === 'processing' && w.awaitingAuthorization ? (
          <>
            <Button onClick={() => setDialog('authorize')}>Enter code</Button>
            <Button
              variant="secondary"
              loading={busy}
              onClick={() => void run(() => adminWalletApi.resendCode(w.id), 'Code sent again')}
            >
              Resend code
            </Button>
          </>
        ) : null}
        {w.status === 'failed' ? (
          <>
            <Button
              loading={busy}
              onClick={() => void run(() => adminWalletApi.retry(w.id), 'Sent again')}
            >
              Retry transfer
            </Button>
            <Button variant="danger" onClick={() => setDialog('give-up')}>
              Give up and return money
            </Button>
          </>
        ) : null}
      </AdminHeader>

      <div className="flex flex-wrap items-center gap-2">
        <WithdrawalStatusChip status={w.status} />
        <span className="text-body-sm text-fg-muted">
          Requested {fmt(w.createdAt)}
          {w.paidAt ? ` · paid ${fmt(w.paidAt)}` : ''}
          {w.attempts > 0 ? ` · ${w.attempts} attempt${w.attempts === 1 ? '' : 's'}` : ''}
        </span>
      </div>

      {w.status === 'review' && w.reviewReasons.length > 0 ? (
        <Banner variant="needs-action">
          Stopped for review: {w.reviewReasons.map((r) => r.label.toLowerCase()).join('; ')}.
        </Banner>
      ) : null}
      {w.needsSecondApprover ? (
        <Banner variant="system">
          {w.secondApprovedById
            ? 'Approved by two admins.'
            : w.approvedById
              ? 'First approval given. A different admin must approve again.'
              : 'This amount needs two different admins to approve.'}
        </Banner>
      ) : null}
      {w.status === 'processing' && w.awaitingAuthorization ? (
        <Banner variant="needs-action">
          The payment provider is holding this transfer until someone enters the one-time code it
          emailed to the merchant account. Nothing is sent until then.
        </Banner>
      ) : null}
      {w.failureReason ? (
        <Banner variant="offline">Transfer failed: {w.failureReason}</Banner>
      ) : null}

      <section className="grid gap-4 md:grid-cols-2">
        <Panel title="Player">
          <Row label="Name">
            <Link href={`/admin/users/${w.player.id}`} className="text-accent hover:underline">
              {w.player.displayName ?? w.player.id.slice(-8)}
            </Link>
          </Row>
          <Row label="Verified name">{w.player.verifiedName ?? 'None yet'}</Row>
          <Row label="Identity tier">{w.player.identityTier}</Row>
          <Row label="KYC">
            <Check ok={w.player.kycStatus === 'verified'} label={w.player.kycStatus} />
          </Row>
          <Row label="Age check">
            <Check
              ok={w.player.ageVerificationStatus === 'verified'}
              label={w.player.ageVerificationStatus}
            />
          </Row>
          <Row label="Wallet">
            <Link
              href={`/admin/users/${w.player.id}/wallet`}
              className="text-accent hover:underline"
            >
              Open ledger
            </Link>
          </Row>
        </Panel>

        <Panel title="Bank account">
          <Row label="Bank">
            {w.bankAccount.bankName ?? w.bankAccount.bankCode} ··{w.bankAccount.accountLast4}
          </Row>
          <Row label="Account name">{w.bankAccount.accountName}</Row>
          <Row label="Name match">
            <Check
              ok={w.bankAccount.nameMatch === 'match'}
              label={
                w.bankAccount.nameMatch === 'match'
                  ? 'Matches verified name'
                  : w.bankAccount.nameMatch === 'mismatch'
                    ? 'Does not match'
                    : 'No verified name to compare'
              }
            />
          </Row>
          <Row label="Added">{fmt(w.bankAccount.addedAt)}</Row>
          <Row label="Provider ref">
            <span className="font-mono text-caption">{w.providerReference ?? '—'}</span>
          </Row>
        </Panel>

        <Panel title="Account checks">
          <Row label="Open dispute">
            <Check ok={!w.checks.openDispute} label={w.checks.openDispute ? 'Yes' : 'None'} />
          </Row>
          <Row label="Sanction">
            <Check
              ok={!w.checks.sanction}
              label={w.checks.sanction ? w.checks.sanction.type : 'None'}
            />
          </Row>
          <Row label="Fraud auto-limit">
            <Check ok={!w.checks.fraudLimited} label={w.checks.fraudLimited ? 'Limited' : 'No'} />
          </Row>
        </Panel>

        <Panel title="Limits">
          {limits ? (
            <>
              <Row label="Used today">
                {formatMinor(w.checks.usedTodayMinor, w.currency)} of{' '}
                {formatMinor(limits.dailyMaxMinor, w.currency)}
              </Row>
              <Row label="Used this month">
                {formatMinor(w.checks.usedThisMonthMinor, w.currency)} of{' '}
                {formatMinor(limits.monthlyMaxMinor, w.currency)}
              </Row>
              <Row label="Review above">{formatMinor(limits.reviewThresholdMinor, w.currency)}</Row>
              <Row label="Two admins above">
                {formatMinor(limits.secondApproverThresholdMinor, w.currency)}
              </Row>
            </>
          ) : (
            <p className="text-body-sm text-fg-muted">No active withdrawal limits.</p>
          )}
        </Panel>
      </section>

      {w.decisionNote ? (
        <Panel title="Decision note">
          <p className="text-body-sm text-fg">{w.decisionNote}</p>
        </Panel>
      ) : null}

      <Sheet
        open={dialog === 'approve'}
        onClose={() => setDialog(null)}
        title={awaitingSecond ? 'Give second approval' : 'Approve withdrawal'}
        footer={
          <Button
            loading={busy}
            onClick={() =>
              void run(
                () => adminWalletApi.approve(w.id, text.trim() || undefined),
                w.needsSecondApprover && !w.approvedById ? 'First approval recorded' : 'Approved',
              )
            }
          >
            Approve {formatMinor(w.amountMinor, w.currency)}
          </Button>
        }
      >
        <p className="text-body-sm text-fg-muted">
          {w.needsSecondApprover && !w.approvedById
            ? 'Your approval is recorded. A different admin must approve before the money is sent.'
            : 'The money is sent to the bank account straight away.'}
        </p>
        <Input
          label="Note (optional)"
          value={text}
          maxLength={500}
          onChange={(e) => setText(e.target.value)}
        />
      </Sheet>

      <Sheet
        open={dialog === 'authorize'}
        onClose={() => setDialog(null)}
        title="Authorize transfer"
        footer={
          <Button
            loading={busy}
            disabled={!/^\d{4,8}$/.test(text.trim())}
            onClick={() =>
              void run(() => adminWalletApi.authorize(w.id, text.trim()), 'Transfer authorized')
            }
          >
            Send {formatMinor(w.amountMinor, w.currency)}
          </Button>
        }
      >
        <p className="text-body-sm text-fg-muted">
          Enter the code the payment provider emailed for this transfer. The money is sent to the
          bank account once the code is accepted.
        </p>
        <Input
          label="Code from the email"
          value={text}
          inputMode="numeric"
          autoComplete="one-time-code"
          maxLength={8}
          onChange={(e) => setText(e.target.value)}
        />
      </Sheet>

      <ReasonSheet
        open={dialog === 'reject'}
        title="Reject withdrawal"
        explain="The money goes back to the player's wallet. They see that it was declined."
        action="Reject"
        busy={busy}
        text={text}
        setText={setText}
        onClose={() => setDialog(null)}
        onConfirm={() => void run(() => adminWalletApi.reject(w.id, text.trim()), 'Rejected')}
      />
      <ReasonSheet
        open={dialog === 'give-up'}
        title="Give up on this transfer"
        explain="Use this only when the bank transfer cannot succeed. The money goes back to the player's wallet."
        action="Return money"
        busy={busy}
        text={text}
        setText={setText}
        onClose={() => setDialog(null)}
        onConfirm={() =>
          void run(() => adminWalletApi.giveUp(w.id, text.trim()), 'Money returned to wallet')
        }
      />
    </div>
  );
}

function ReasonSheet(props: {
  open: boolean;
  title: string;
  explain: string;
  action: string;
  busy: boolean;
  text: string;
  setText: (v: string) => void;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const tooShort = props.text.trim().length < 5;
  return (
    <Sheet
      open={props.open}
      onClose={props.onClose}
      title={props.title}
      footer={
        <Button variant="danger" loading={props.busy} disabled={tooShort} onClick={props.onConfirm}>
          {props.action}
        </Button>
      }
    >
      <p className="text-body-sm text-fg-muted">{props.explain}</p>
      <Input
        label="Reason (shown in the audit log)"
        value={props.text}
        maxLength={500}
        onChange={(e) => props.setText(e.target.value)}
        helper="At least 5 characters."
      />
    </Sheet>
  );
}

function Panel({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="surface-card flex flex-col gap-2 rounded-card p-4">
      <h2 className="label-caps text-fg-muted">{title}</h2>
      <dl className="flex flex-col gap-1.5 text-body-sm">{children}</dl>
    </div>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-3">
      <dt className="text-fg-muted">{label}</dt>
      <dd className="text-right text-fg">{children}</dd>
    </div>
  );
}

function Check({ ok, label }: { ok: boolean; label: string }) {
  return (
    <StatusChip label={label} variant={ok ? 'win' : 'dispute'} icon={ok ? 'check' : undefined} />
  );
}
