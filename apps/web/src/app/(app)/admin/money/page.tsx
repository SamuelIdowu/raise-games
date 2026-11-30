'use client';

import { useState, type ReactNode } from 'react';
import {
  adminWalletApi,
  type FeeSchedule,
  type StakeBand,
  type WithdrawalLimitRule,
} from '@raise/api-client';
import {
  Button,
  EmptyState,
  Input,
  Select,
  StatusChip,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeaderCell,
  TableRow,
  useToast,
} from '@/components/ui';
import { AdminHeader, LoadState, useAdminData, useStepUp } from '@/features/admin/admin-kit';
import { formatBps, formatMinor, minorToInput, parseMajorToMinor } from '@/lib/money';

const TIERS = ['tier0_unverified', 'tier1_phone_verified', 'tier2_kyc', 'tier3_kyc_plus'];

/**
 * Sprint 19: the money settings the owner decides (PRD "Revenue model"). Everything here is
 * versioned data: a challenge keeps the fee schedule it was created under, and each saved
 * cap or limit becomes a new version that replaces the active one. Admins only, audited.
 */
export default function MoneySettingsPage() {
  return (
    <div className="flex flex-col gap-8">
      <AdminHeader title="Money settings" />
      <FeeSchedules />
      <StakeCaps />
      <WithdrawalLimits />
    </div>
  );
}

// ---------------------------------------------------------------- shared

function useAction() {
  const { toast } = useToast();
  const withStepUp = useStepUp();
  const [busy, setBusy] = useState(false);
  const run = async (fn: () => Promise<unknown>, ok: string): Promise<boolean> => {
    setBusy(true);
    try {
      await withStepUp(fn);
      toast({ title: ok });
      return true;
    } catch (e) {
      toast({
        title: 'Could not save',
        description: e instanceof Error ? e.message : undefined,
        variant: 'error',
      });
      return false;
    } finally {
      setBusy(false);
    }
  };
  return { busy, run };
}

function Section({
  title,
  explain,
  children,
}: {
  title: string;
  explain: string;
  children: ReactNode;
}) {
  return (
    <section className="flex flex-col gap-3">
      <div>
        <h2 className="font-display text-h3 font-semibold text-fg">{title}</h2>
        <p className="text-body-sm text-fg-muted">{explain}</p>
      </div>
      {children}
    </section>
  );
}

function MoneyInput(props: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  hint?: string;
}) {
  const invalid = props.value !== '' && parseMajorToMinor(props.value) === null;
  return (
    <Input
      label={props.label}
      inputMode="decimal"
      value={props.value}
      onChange={(e) => props.onChange(e.target.value)}
      error={invalid ? 'Enter an amount like 1500 or 1500.50' : undefined}
      helper={props.hint}
    />
  );
}

const minorOf = (v: string) => parseMajorToMinor(v);

// ---------------------------------------------------------------- fee schedules

function FeeSchedules() {
  const { data, error, reload } = useAdminData(() => adminWalletApi.feeSchedules(), []);
  const { busy, run } = useAction();
  const [currency, setCurrency] = useState('NGN');
  const [feePercent, setFeePercent] = useState('');
  const [holdHours, setHoldHours] = useState('48');
  const [bands, setBands] = useState<Array<{ label: string; min: string; max: string }>>([]);

  const feeBps = /^\d+(\.\d{1,2})?$/.test(feePercent) ? Math.round(Number(feePercent) * 100) : null;
  const hours = /^\d+$/.test(holdHours) ? Number(holdHours) : null;
  const parsedBands: StakeBand[] | null = bands.every(
    (b) => b.label.trim() && minorOf(b.min) !== null && minorOf(b.max) !== null,
  )
    ? bands.map((b) => ({
        label: b.label.trim(),
        minMinor: minorOf(b.min)!,
        maxMinor: minorOf(b.max)!,
      }))
    : null;
  const valid = feeBps !== null && feeBps <= 10_000 && hours !== null && parsedBands !== null;

  const create = async () => {
    if (!valid) return;
    const ok = await run(
      () =>
        adminWalletApi.createFeeSchedule({
          currency,
          feeBps: feeBps!,
          payoutHoldHours: hours!,
          stakeBands: parsedBands!,
        }),
      'Fee schedule saved (not active yet)',
    );
    if (ok) {
      setFeePercent('');
      setBands([]);
      reload();
    }
  };
  const activate = async (f: FeeSchedule) => {
    if (
      await run(
        () => adminWalletApi.activateFeeSchedule(f.id),
        `Version ${f.version} is now active`,
      )
    )
      reload();
  };

  return (
    <Section
      title="Fee schedules"
      explain="The platform fee taken from each staked pot, how long winnings wait for the dispute window, and the stake bands on the board. New challenges use the active version; staked play stays off until one is active."
    >
      <LoadState error={error} loading={!data && !error} onRetry={reload} />
      {data && data.length === 0 ? (
        <EmptyState icon="info" title="No fee schedules" description="Create one below." />
      ) : null}
      {data && data.length > 0 ? (
        <Table aria-label="Fee schedules">
          <TableHead>
            <TableHeaderCell>Currency</TableHeaderCell>
            <TableHeaderCell>Version</TableHeaderCell>
            <TableHeaderCell>Fee</TableHeaderCell>
            <TableHeaderCell>Winnings wait</TableHeaderCell>
            <TableHeaderCell>Stake bands</TableHeaderCell>
            <TableHeaderCell>State</TableHeaderCell>
            <TableHeaderCell>
              <span className="sr-only">Actions</span>
            </TableHeaderCell>
          </TableHead>
          <TableBody>
            {data.map((f) => {
              const settable = typeof f.params.feeBps === 'number';
              return (
                <TableRow key={f.id}>
                  <TableCell>{f.currency}</TableCell>
                  <TableCell className="tabular">v{f.version}</TableCell>
                  <TableCell>{formatBps(f.params.feeBps)}</TableCell>
                  <TableCell>
                    {f.params.payoutHoldHours !== undefined
                      ? `${f.params.payoutHoldHours} h`
                      : 'Default (48 h)'}
                  </TableCell>
                  <TableCell className="text-caption">
                    {(f.params.stakeBands ?? []).length === 0
                      ? '—'
                      : (f.params.stakeBands ?? [])
                          .map(
                            (b) =>
                              `${b.label}: ${formatMinor(b.minMinor, f.currency)}–${formatMinor(b.maxMinor, f.currency)}`,
                          )
                          .join(', ')}
                  </TableCell>
                  <TableCell>
                    {f.active ? (
                      <StatusChip label="Active" variant="accent" icon="check" />
                    ) : settable ? (
                      <StatusChip label="Inactive" variant="muted" />
                    ) : (
                      <StatusChip label="Placeholder" variant="dispute" />
                    )}
                  </TableCell>
                  <TableCell className="text-right">
                    {!f.active && settable ? (
                      <Button
                        size="sm"
                        variant="secondary"
                        loading={busy}
                        onClick={() => void activate(f)}
                      >
                        Activate
                      </Button>
                    ) : null}
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      ) : null}

      <div className="surface-card flex flex-col gap-3 rounded-card p-4">
        <h3 className="label-caps text-fg-muted">New version</h3>
        <div className="grid gap-3 md:grid-cols-3">
          <Input
            label="Currency"
            value={currency}
            maxLength={3}
            onChange={(e) => setCurrency(e.target.value.toUpperCase())}
          />
          <Input
            label="Fee (% of pot)"
            inputMode="decimal"
            value={feePercent}
            onChange={(e) => setFeePercent(e.target.value)}
            error={
              feePercent && (feeBps === null || feeBps > 10_000) ? 'Enter 0 to 100' : undefined
            }
          />
          <Input
            label="Winnings wait (hours)"
            inputMode="numeric"
            value={holdHours}
            onChange={(e) => setHoldHours(e.target.value)}
            error={holdHours && hours === null ? 'Whole hours' : undefined}
          />
        </div>
        {bands.map((b, i) => (
          <div key={i} className="grid items-end gap-3 md:grid-cols-[1fr_1fr_1fr_auto]">
            <Input
              label="Band label"
              value={b.label}
              maxLength={40}
              onChange={(e) =>
                setBands((xs) => xs.map((x, j) => (j === i ? { ...x, label: e.target.value } : x)))
              }
            />
            <MoneyInput
              label="From"
              value={b.min}
              onChange={(v) => setBands((xs) => xs.map((x, j) => (j === i ? { ...x, min: v } : x)))}
            />
            <MoneyInput
              label="To"
              value={b.max}
              onChange={(v) => setBands((xs) => xs.map((x, j) => (j === i ? { ...x, max: v } : x)))}
            />
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setBands((xs) => xs.filter((_, j) => j !== i))}
            >
              Remove
            </Button>
          </div>
        ))}
        <div className="flex flex-wrap gap-2">
          <Button
            variant="secondary"
            size="sm"
            onClick={() => setBands((xs) => [...xs, { label: '', min: '', max: '' }])}
          >
            Add stake band
          </Button>
          <Button size="sm" disabled={!valid} loading={busy} onClick={() => void create()}>
            Save as new version
          </Button>
        </div>
      </div>
    </Section>
  );
}

// ---------------------------------------------------------------- stake caps

function StakeCaps() {
  const { data, error, reload } = useAdminData(() => adminWalletApi.stakeLimits(), []);
  const { busy, run } = useAction();
  const [scope, setScope] = useState<'tier' | 'restriction'>('tier');
  const [key, setKey] = useState(TIERS[1]!);
  const [currency, setCurrency] = useState('NGN');
  const [max, setMax] = useState('');
  const maxMinor = minorOf(max);

  const save = async () => {
    if (maxMinor === null || !key.trim()) return;
    const ok = await run(
      () =>
        adminWalletApi.setStakeLimit({ scope, key: key.trim(), currency, maxStakeMinor: maxMinor }),
      'Stake cap saved',
    );
    if (ok) {
      setMax('');
      reload();
    }
  };

  return (
    <Section
      title="Stake caps"
      explain="The most a player can stake on one challenge, by identity tier, and by account restriction (for example fraud_limited). The lowest cap that applies wins; no tier cap means no stakes."
    >
      <LoadState error={error} loading={!data && !error} onRetry={reload} />
      {data && data.length > 0 ? (
        <Table aria-label="Stake caps">
          <TableHead>
            <TableHeaderCell>Applies to</TableHeaderCell>
            <TableHeaderCell>Currency</TableHeaderCell>
            <TableHeaderCell className="text-right">Max stake</TableHeaderCell>
            <TableHeaderCell>Version</TableHeaderCell>
          </TableHead>
          <TableBody>
            {data.map((r) => (
              <TableRow key={r.id}>
                <TableCell>
                  <span className="text-fg-muted">{r.scope}:</span>{' '}
                  <span className="font-mono text-caption">{r.key}</span>
                </TableCell>
                <TableCell>{r.currency}</TableCell>
                <TableCell className="text-right tabular">
                  {formatMinor(r.maxStakeMinor, r.currency)}
                </TableCell>
                <TableCell className="tabular">v{r.version}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      ) : null}
      <div className="surface-card grid items-end gap-3 rounded-card p-4 md:grid-cols-5">
        <Select
          label="Scope"
          value={scope}
          onChange={(v) => {
            const s = v as 'tier' | 'restriction';
            setScope(s);
            setKey(s === 'tier' ? TIERS[1]! : 'fraud_limited');
          }}
          options={[
            { value: 'tier', label: 'Identity tier' },
            { value: 'restriction', label: 'Restriction' },
          ]}
        />
        {scope === 'tier' ? (
          <Select
            label="Tier"
            value={key}
            onChange={(v) => setKey(v)}
            options={TIERS.map((t) => ({ value: t, label: t }))}
          />
        ) : (
          <Input label="Restriction" value={key} onChange={(e) => setKey(e.target.value)} />
        )}
        <Input
          label="Currency"
          value={currency}
          maxLength={3}
          onChange={(e) => setCurrency(e.target.value.toUpperCase())}
        />
        <MoneyInput label="Max stake" value={max} onChange={setMax} />
        <Button disabled={maxMinor === null} loading={busy} onClick={() => void save()}>
          Save cap
        </Button>
      </div>
    </Section>
  );
}

// ---------------------------------------------------------------- withdrawal limits

const LIMIT_FIELDS = [
  ['minMinor', 'Minimum'],
  ['maxPerRequestMinor', 'Most per request'],
  ['dailyMaxMinor', 'Daily total'],
  ['monthlyMaxMinor', 'Monthly total'],
  ['reviewThresholdMinor', 'Review from'],
  ['secondApproverThresholdMinor', 'Two admins from'],
] as const;
type LimitField = (typeof LIMIT_FIELDS)[number][0];

function WithdrawalLimits() {
  const { data, error, reload } = useAdminData(() => adminWalletApi.withdrawalLimits(), []);
  const { busy, run } = useAction();
  const [scope, setScope] = useState<'default' | 'tier'>('default');
  const [key, setKey] = useState('default');
  const [currency, setCurrency] = useState('NGN');
  const [cooldown, setCooldown] = useState('24');
  const [amounts, setAmounts] = useState<Record<LimitField, string>>({
    minMinor: '',
    maxPerRequestMinor: '',
    dailyMaxMinor: '',
    monthlyMaxMinor: '',
    reviewThresholdMinor: '',
    secondApproverThresholdMinor: '',
  });

  const parsed = Object.fromEntries(LIMIT_FIELDS.map(([f]) => [f, minorOf(amounts[f])])) as Record<
    LimitField,
    number | null
  >;
  const cooldownHours = /^\d+$/.test(cooldown) ? Number(cooldown) : null;
  const complete = LIMIT_FIELDS.every(([f]) => parsed[f] !== null) && cooldownHours !== null;
  const ordered =
    complete &&
    parsed.minMinor! > 0 &&
    parsed.maxPerRequestMinor! >= parsed.minMinor! &&
    parsed.dailyMaxMinor! >= parsed.maxPerRequestMinor! &&
    parsed.monthlyMaxMinor! >= parsed.dailyMaxMinor! &&
    parsed.reviewThresholdMinor! > 0 &&
    parsed.secondApproverThresholdMinor! >= parsed.reviewThresholdMinor!;

  const edit = (r: WithdrawalLimitRule) => {
    setScope(r.scope);
    setKey(r.key);
    setCurrency(r.currency);
    setCooldown(String(r.destinationCooldownHours));
    setAmounts(
      Object.fromEntries(LIMIT_FIELDS.map(([f]) => [f, minorToInput(r[f])])) as Record<
        LimitField,
        string
      >,
    );
  };
  const save = async () => {
    if (!ordered) return;
    const ok = await run(
      () =>
        adminWalletApi.setWithdrawalLimit({
          scope,
          key,
          currency,
          destinationCooldownHours: cooldownHours!,
          ...(parsed as Record<LimitField, number>),
        }),
      'Withdrawal limits saved',
    );
    if (ok) reload();
  };

  return (
    <Section
      title="Withdrawal limits"
      explain="Bounds and rolling totals per player, when a withdrawal stops for review, when two admins must approve, and how long a new bank account waits before first use. A tier row beats the default row; no row means no withdrawals."
    >
      <LoadState error={error} loading={!data && !error} onRetry={reload} />
      {data && data.length > 0 ? (
        <Table aria-label="Withdrawal limits">
          <TableHead>
            <TableHeaderCell>Applies to</TableHeaderCell>
            {LIMIT_FIELDS.map(([f, label]) => (
              <TableHeaderCell key={f} className="text-right">
                {label}
              </TableHeaderCell>
            ))}
            <TableHeaderCell>New account wait</TableHeaderCell>
            <TableHeaderCell>
              <span className="sr-only">Actions</span>
            </TableHeaderCell>
          </TableHead>
          <TableBody>
            {data.map((r) => (
              <TableRow key={r.id}>
                <TableCell>
                  <span className="font-mono text-caption">{r.key}</span> · {r.currency} · v
                  {r.version}
                </TableCell>
                {LIMIT_FIELDS.map(([f]) => (
                  <TableCell key={f} className="text-right tabular">
                    {formatMinor(r[f], r.currency)}
                  </TableCell>
                ))}
                <TableCell>{r.destinationCooldownHours} h</TableCell>
                <TableCell className="text-right">
                  <Button size="sm" variant="ghost" onClick={() => edit(r)}>
                    Edit
                  </Button>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      ) : null}
      <div className="surface-card flex flex-col gap-3 rounded-card p-4">
        <div className="grid gap-3 md:grid-cols-4">
          <Select
            label="Applies to"
            value={scope}
            onChange={(v) => {
              const s = v as 'default' | 'tier';
              setScope(s);
              setKey(s === 'default' ? 'default' : 'tier2_kyc');
            }}
            options={[
              { value: 'default', label: 'Everyone (default)' },
              { value: 'tier', label: 'One identity tier' },
            ]}
          />
          {scope === 'tier' ? (
            <Select
              label="Tier"
              value={key}
              onChange={(v) => setKey(v)}
              options={TIERS.map((t) => ({ value: t, label: t }))}
            />
          ) : (
            <div />
          )}
          <Input
            label="Currency"
            value={currency}
            maxLength={3}
            onChange={(e) => setCurrency(e.target.value.toUpperCase())}
          />
          <Input
            label="New account wait (hours)"
            inputMode="numeric"
            value={cooldown}
            onChange={(e) => setCooldown(e.target.value)}
          />
        </div>
        <div className="grid gap-3 md:grid-cols-3">
          {LIMIT_FIELDS.map(([f, label]) => (
            <MoneyInput
              key={f}
              label={label}
              value={amounts[f]}
              onChange={(v) => setAmounts((a) => ({ ...a, [f]: v }))}
            />
          ))}
        </div>
        {complete && !ordered ? (
          <p className="text-body-sm text-danger">
            Amounts must rise in order: minimum ≤ per request ≤ daily ≤ monthly, and review ≤ two
            admins.
          </p>
        ) : null}
        <div>
          <Button disabled={!ordered} loading={busy} onClick={() => void save()}>
            Save limits
          </Button>
        </div>
      </div>
    </Section>
  );
}
