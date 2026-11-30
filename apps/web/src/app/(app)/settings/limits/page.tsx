'use client';

import { useEffect, useState } from 'react';
import { ApiError, limitsApi, type LimitPeriods, type LimitsView } from '@raise/api-client';
import {
  Banner,
  Button,
  ButtonLink,
  Card,
  Input,
  PageHeader,
  Select,
  Sheet,
  useToast,
} from '@/components/ui';
import { formatMinor, minorToInput, parseMajorToMinor } from '@/lib/money';

type Period = keyof LimitPeriods;
const PERIODS: Array<[Period, string]> = [
  ['daily', 'Per day'],
  ['weekly', 'Per week'],
  ['monthly', 'Per month'],
];

const BREAKS = [
  { value: '1', label: '24 hours' },
  { value: '7', label: '7 days' },
  { value: '30', label: '30 days' },
  { value: '182', label: '6 months' },
  { value: '365', label: '1 year' },
];

const fmtDate = (iso: string) =>
  new Date(iso).toLocaleString('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'Africa/Lagos',
  });

/**
 * Sprint 20: responsible-gaming controls (PRD Stage 2 gate). Lowering a limit works at once;
 * raising or removing one waits 24 hours; a break blocks stakes and deposits and cannot be
 * cut short. Withdrawals stay open during a break: a player can always take money out.
 */
export default function LimitsPage() {
  const { toast } = useToast();
  const [view, setView] = useState<LimitsView | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    limitsApi
      .get()
      .then(setView)
      .catch((e: unknown) => {
        if (e instanceof ApiError && e.status === 404) setUnavailable(true);
        else setError(e instanceof Error ? e.message : 'Could not load your limits.');
      });
  }, []);

  const save = async (body: Parameters<typeof limitsApi.update>[0], ok: string) => {
    try {
      const next = await limitsApi.update(body);
      setView((v) => (v ? { ...next, stakeUsed: next.stakeUsed ?? v.stakeUsed } : next));
      toast({ title: ok });
      return true;
    } catch (e) {
      toast({
        title: 'Could not save',
        description: e instanceof Error ? e.message : undefined,
        variant: 'error',
      });
      return false;
    }
  };

  return (
    <div className="mx-auto flex w-full max-w-[720px] flex-col gap-4">
      <PageHeader eyebrow="Your account" title="Limits and breaks" />
      {error ? <Banner variant="system">{error}</Banner> : null}
      {unavailable ? (
        <Card className="flex flex-col gap-3">
          <p className="text-body text-fg">
            Limits open when staked challenges arrive in your state. Challenges are free until then.
          </p>
          <ButtonLink href="/settings" variant="secondary">
            Back to settings
          </ButtonLink>
        </Card>
      ) : null}
      {view ? (
        <>
          {view.selfExcludedUntil && new Date(view.selfExcludedUntil) > new Date() ? (
            <Banner variant="needs-action">
              You are on a break until {fmtDate(view.selfExcludedUntil)}. Stakes and deposits are
              paused; you can still withdraw.
            </Banner>
          ) : null}
          <LimitCard
            title="Stake limits"
            explain="The most you can put into challenges in each period. Stakes that are returned do not count."
            currency={view.currency}
            limits={view.limits}
            used={view.stakeUsed}
            pending={view.pending}
            pendingAt={view.pendingEffectiveAt}
            onSave={(limits) => save({ limits }, 'Stake limits saved')}
          />
          <LimitCard
            title="Deposit limits"
            explain="The most you can add to your wallet in each period."
            currency={view.currency}
            limits={view.deposit.limits}
            used={view.deposit.used}
            pending={view.deposit.pending}
            pendingAt={view.deposit.pendingEffectiveAt}
            onSave={(depositLimits) => save({ depositLimits }, 'Deposit limits saved')}
          />
          <BreakCard onSave={(days) => save({ selfExcludeDays: days }, 'Your break has started')} />
        </>
      ) : null}
    </div>
  );
}

function LimitCard(props: {
  title: string;
  explain: string;
  currency: string;
  limits: LimitPeriods;
  used: Partial<Record<Period, number>>;
  pending: Partial<LimitPeriods> | null;
  pendingAt: string | null;
  onSave: (limits: Partial<LimitPeriods>) => Promise<boolean>;
}) {
  const initial = () =>
    Object.fromEntries(
      PERIODS.map(([p]) => [p, props.limits[p] === null ? '' : minorToInput(props.limits[p]!)]),
    ) as Record<Period, string>;
  const [draft, setDraft] = useState<Record<Period, string>>(initial);
  const [busy, setBusy] = useState(false);

  const parsed = Object.fromEntries(
    PERIODS.map(([p]) => [p, draft[p].trim() === '' ? null : parseMajorToMinor(draft[p])]),
  ) as Record<Period, number | null>;
  const invalid = PERIODS.some(([p]) => draft[p].trim() !== '' && parsed[p] === null);
  const changes = Object.fromEntries(
    PERIODS.filter(([p]) => parsed[p] !== props.limits[p]).map(([p]) => [p, parsed[p]]),
  ) as Partial<LimitPeriods>;
  const loosening = PERIODS.some(
    ([p]) =>
      p in changes &&
      props.limits[p] !== null &&
      (changes[p] === null || (changes[p] as number) > (props.limits[p] as number)),
  );

  return (
    <Card as="section" className="flex flex-col gap-3">
      <div>
        <h2 className="font-display text-h3 font-semibold text-fg">{props.title}</h2>
        <p className="text-body-sm text-fg-muted">{props.explain}</p>
      </div>
      <div className="grid gap-3 md:grid-cols-3">
        {PERIODS.map(([p, label]) => (
          <div key={p} className="flex flex-col gap-1">
            <Input
              label={label}
              inputMode="decimal"
              placeholder="No limit"
              value={draft[p]}
              onChange={(e) => setDraft((d) => ({ ...d, [p]: e.target.value }))}
              error={draft[p].trim() !== '' && parsed[p] === null ? 'Enter an amount' : undefined}
            />
            {props.limits[p] !== null ? (
              <p className="text-caption text-fg-muted tabular">
                Used {formatMinor(props.used[p] ?? 0, props.currency)} of{' '}
                {formatMinor(props.limits[p]!, props.currency)}
              </p>
            ) : null}
          </div>
        ))}
      </div>
      {props.pending && props.pendingAt ? (
        <p className="text-body-sm text-fg-muted">
          Waiting to take effect on {fmtDate(props.pendingAt)}:{' '}
          {PERIODS.filter(([p]) => p in props.pending!)
            .map(([p, label]) => {
              const v = props.pending![p];
              return `${label.toLowerCase()} ${v === null || v === undefined ? 'no limit' : formatMinor(v, props.currency)}`;
            })
            .join(', ')}
          .
        </p>
      ) : null}
      {loosening ? (
        <p className="text-body-sm text-fg-muted">
          Raising or removing a limit takes effect after 24 hours.
        </p>
      ) : null}
      <div>
        <Button
          loading={busy}
          disabled={invalid || Object.keys(changes).length === 0}
          onClick={async () => {
            setBusy(true);
            await props.onSave(changes);
            setBusy(false);
          }}
        >
          Save
        </Button>
      </div>
    </Card>
  );
}

function BreakCard({ onSave }: { onSave: (days: number) => Promise<boolean> }) {
  const [days, setDays] = useState('7');
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const label = BREAKS.find((b) => b.value === days)?.label ?? `${days} days`;
  return (
    <Card as="section" className="flex flex-col gap-3">
      <div>
        <h2 className="font-display text-h3 font-semibold text-fg">Take a break</h2>
        <p className="text-body-sm text-fg-muted">
          Pause stakes and deposits for a while. A break cannot be shortened or cancelled once it
          starts. Free challenges and withdrawals stay open.
        </p>
      </div>
      <div className="flex flex-wrap items-end gap-3">
        <div className="w-48">
          <Select label="For" value={days} onChange={setDays} options={BREAKS} />
        </div>
        <Button variant="danger" onClick={() => setConfirm(true)}>
          Start break
        </Button>
      </div>
      <Sheet
        open={confirm}
        onClose={() => setConfirm(false)}
        title={`Take a ${label} break?`}
        footer={
          <Button
            variant="danger"
            loading={busy}
            onClick={async () => {
              setBusy(true);
              if (await onSave(Number(days))) setConfirm(false);
              setBusy(false);
            }}
          >
            Start {label} break
          </Button>
        }
      >
        <p className="text-body-sm text-fg">
          For {label} you will not be able to stake or deposit. This cannot be undone early.
        </p>
      </Sheet>
    </Card>
  );
}
