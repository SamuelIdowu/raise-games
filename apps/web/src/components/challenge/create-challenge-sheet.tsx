'use client';

import { useId, useMemo, useState } from 'react';
import { challengesApi, type AcceptanceWindow, type Game } from '@raise/api-client';
import Link from 'next/link';
import { Banner, Button, Icon, Input, Select, Sheet, useToast } from '@/components/ui';
import { formatBps, formatMinor, parseMajorToMinor } from '@/lib/money';
import { STAKING_CLOSED_COPY, bandFor, stakeTerms, useStaking } from '@/lib/staking';
import { formatAbsolute, formatTimeWindow } from '@/lib/time';
import { closesAt, windowsFor } from '@/lib/acceptance';
import { PlayerPicker, type PickedPlayer } from './player-picker';
import { useNow } from '@/lib/use-now';
import { offerPushNotifications } from '@/components/shell/LiveNotifications';

export const RULES_MAX = 2000;
const DURATIONS = [
  { minutes: 30, label: '30 minutes' },
  { minutes: 60, label: '1 hour' },
  { minutes: 120, label: '2 hours' },
  { minutes: 180, label: '3 hours' },
];

/** Group challenges: 2 to this many players; the first to accept plays. */
export const GROUP_MAX = 10;

type Audience = 'open' | 'direct' | 'group';

const AUDIENCES: Array<{ key: Audience; label: string; hint: string }> = [
  { key: 'open', label: 'Anyone', hint: 'Posted on the board for every player of this game.' },
  { key: 'direct', label: 'One player', hint: 'Only they see it and can accept.' },
  {
    key: 'group',
    label: 'A group',
    hint: `Send it to 2–${GROUP_MAX} players. The first to accept plays; it closes for the rest.`,
  },
];

export interface DirectTarget {
  userId: string;
  username: string;
  gameKey: string;
}

function pad(n: number) {
  return String(n).padStart(2, '0');
}

/** Next half hour, at least 15 minutes from now, as local date + time input values. */
function defaultStart(now = new Date()): { date: string; time: string } {
  const d = new Date(now.getTime() + 15 * 60_000);
  d.setSeconds(0, 0);
  d.setMinutes(d.getMinutes() < 30 ? 30 : 60);
  return {
    date: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`,
    time: `${pad(d.getHours())}:${pad(d.getMinutes())}`,
  };
}

/** Local date + time inputs → Date (interpreted in the browser's timezone). */
export function toStart(date: string, time: string): Date | null {
  if (!date || !time) return null;
  const d = new Date(`${date}T${time}:00`);
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * Create challenge sheet (Design §8, UX Flow 2): game and format pre-selected from the
 * board's game switcher, rules, time window, the stake (Sprint 21: free unless staking is
 * open for this player; amounts and fees are stated before posting, ADR 0003 §4), then a
 * summary step whose button names the action ("Post challenge"). Who can
 * accept: anyone on the board, one chosen player, or a group of 2-10 (first to accept). One
 * idempotency key per opened sheet, so a retry after a dropped response never posts twice.
 */
export function CreateChallengeSheet({
  open,
  onClose,
  onCreated,
  games,
  initialGameKey,
  target,
}: {
  open: boolean;
  onClose: () => void;
  onCreated: (challengeId: string) => void;
  games: Game[];
  initialGameKey?: string;
  target?: DirectTarget;
}) {
  const { toast } = useToast();
  const ids = useId();
  const firstGame =
    target?.gameKey ??
    (initialGameKey && initialGameKey !== 'all' ? initialGameKey : games[0]?.key) ??
    '';
  const [pickedGame, setGameKey] = useState(firstGame);
  const [pickedFormat, setFormatKey] = useState('');
  // Worked out on every render: the sheet can open before the games list arrives
  // (/play?create=1), and defaults stored at that moment would stay empty. A direct
  // target's game is never swapped for another one.
  const game = games.find((g) => g.key === pickedGame) ?? (target ? undefined : games[0]);
  const gameKey = game?.key ?? pickedGame;
  const format = game?.formats.find((f) => f.key === pickedFormat) ?? game?.formats[0];
  const formatKey = format?.key ?? '';
  const initial = useMemo(() => defaultStart(), []);
  const [date, setDate] = useState(initial.date);
  const [time, setTime] = useState(initial.time);
  const [duration, setDuration] = useState(60);
  const [openFor, setOpenFor] = useState<AcceptanceWindow>('until_start');
  const [rules, setRules] = useState('');
  const [step, setStep] = useState<'form' | 'summary'>('form');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [idempotencyKey] = useState(() => crypto.randomUUID());
  const [audience, setAudience] = useState<Audience>(target ? 'direct' : 'open');
  const [picked, setPicked] = useState<PickedPlayer[]>(
    target ? [{ userId: target.userId, username: target.username }] : [],
  );

  // Sprint 21: stake (free unless staking is open for this player).
  const { info: staking } = useStaking();
  const [stakeText, setStakeText] = useState('');
  const stakeMinor = stakeText.trim() === '' ? 0 : parseMajorToMinor(stakeText);
  const canStake = Boolean(staking?.enabled);
  const feeBps = staking?.feeBps ?? 0;
  const terms = stakeTerms(stakeMinor ?? 0, feeBps);
  const band = staking && stakeMinor ? bandFor(stakeMinor, staking.stakeBands) : null;
  const stakeError =
    !canStake || stakeMinor === 0
      ? null
      : stakeMinor === null
        ? 'Enter an amount like 1500 or 1500.50'
        : stakeMinor > staking!.capMinor
          ? `Your limit is ${formatMinor(staking!.capMinor)} per challenge`
          : stakeMinor > staking!.availableMinor
            ? `You have ${formatMinor(staking!.availableMinor)} available`
            : null;
  const staked = canStake && Boolean(stakeMinor) && !stakeError;

  const now = useNow(15_000);
  const startsAt = toStart(date, time);
  const endsAt = startsAt ? new Date(startsAt.getTime() + duration * 60_000) : null;
  const startError = !startsAt
    ? 'Pick a date and start time'
    : startsAt.getTime() <= now + 5 * 60_000
      ? 'Start at least 5 minutes from now'
      : null;
  const windows = windowsFor(now, startsAt?.getTime() ?? null);
  // A shorter start time can rule out the window picked earlier: fall back to "until start".
  const acceptWindow: AcceptanceWindow = windows.some((w) => w.value === openFor)
    ? openFor
    : 'until_start';
  const closes = startsAt ? new Date(closesAt(now, startsAt.getTime(), acceptWindow)) : null;
  const closesLabel = closes ? formatAbsolute(closes.toISOString()) : null;
  const rulesTooLong = [...rules].length > RULES_MAX;
  const audienceError =
    audience === 'direct' && picked.length !== 1
      ? 'Pick the player to challenge'
      : audience === 'group' && picked.length < 2
        ? 'Pick at least 2 players for a group'
        : null;
  const canReview = Boolean(
    game && format && !startError && !rulesTooLong && !audienceError && !stakeError,
  );
  const direct = audience === 'direct' ? picked[0] : undefined;
  const names = picked.map((p) => p.username);

  const submit = async () => {
    if (!startsAt || !endsAt || !game || !format) return;
    setBusy(true);
    setError(null);
    try {
      const { id } = await challengesApi.create({
        gameKey: game.key,
        formatKey: format.key,
        rules: rules.trim() || undefined,
        startsAt: startsAt.toISOString(),
        endsAt: endsAt.toISOString(),
        acceptanceWindow: acceptWindow,
        targetPlayerId: direct?.userId,
        targetPlayerIds: audience === 'group' ? picked.map((p) => p.userId) : undefined,
        idempotencyKey,
        ...(staked ? { stakeAmountMinor: stakeMinor!, currency: staking!.currency } : {}),
      });
      toast({
        title: direct
          ? `Challenge sent to ${direct.username}`
          : audience === 'group'
            ? `Challenge sent to ${picked.length} players`
            : 'Challenge posted',
        description: staked
          ? `Your stake of ${formatMinor(stakeMinor!)} is held until the match is settled.`
          : closesLabel
            ? `Open for accepts until ${closesLabel}.`
            : undefined,
        variant: 'status',
      });
      offerPushNotifications();
      onCreated(id);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not post the challenge');
      setStep('form');
    } finally {
      setBusy(false);
    }
  };

  const title = direct
    ? `Challenge ${direct.username}`
    : audience === 'group'
      ? 'Challenge a group'
      : 'Create challenge';

  return (
    <Sheet
      open={open}
      onClose={onClose}
      title={title}
      size="lg"
      footer={
        step === 'form' ? (
          <div className="flex flex-col gap-2">
            <Button variant="ghost" fullWidth onClick={onClose}>
              Close
            </Button>
            <Button
              fullWidth
              disabled={!canReview}
              hint={
                !canReview
                  ? (audienceError ??
                    (game ? null : 'Loading games') ??
                    startError ??
                    stakeError ??
                    (rulesTooLong ? 'Rules are too long' : undefined))
                  : undefined
              }
              onClick={() => setStep('summary')}
            >
              Review
            </Button>
          </div>
        ) : (
          <div className="flex gap-2">
            <Button variant="ghost" fullWidth onClick={() => setStep('form')} disabled={busy}>
              Back
            </Button>
            <Button fullWidth loading={busy} onClick={submit}>
              {audience === 'open' ? 'Post challenge' : 'Confirm challenge'}
            </Button>
          </div>
        )
      }
    >
      {error ? (
        <Banner variant="system" className="mb-4">
          <span className="inline-flex items-center gap-1.5 text-loss">
            <Icon name="alert-triangle" size={16} aria-hidden /> {error}
          </span>
        </Banner>
      ) : null}

      {step === 'form' ? (
        <div className="space-y-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <Select
              label="Game"
              value={gameKey}
              disabled={Boolean(target)}
              options={games.map((g) => ({ value: g.key, label: g.name }))}
              onChange={(v) => {
                setGameKey(v);
                // Picked players must play the chosen game.
                if (v !== gameKey) setPicked([]);
                const next = games.find((g) => g.key === v);
                setFormatKey(next?.formats[0]?.key ?? '');
              }}
            />
            <Select
              label="Format"
              value={formatKey}
              options={(game?.formats ?? []).map((f) => ({ value: f.key, label: f.name }))}
              onChange={setFormatKey}
            />
          </div>

          <fieldset className="space-y-3">
            <legend className="mb-1 text-body-sm text-fg">Who can accept</legend>
            <div
              role="radiogroup"
              aria-label="Who can accept"
              className="grid h-11 grid-cols-3 rounded-control border border-line bg-surface p-1 lg:h-10"
            >
              {AUDIENCES.map((a) => (
                <button
                  key={a.key}
                  type="button"
                  role="radio"
                  aria-checked={audience === a.key}
                  onClick={() => {
                    setAudience(a.key);
                    if (a.key === 'direct') setPicked((p) => p.slice(0, 1));
                  }}
                  className={`rounded-[calc(var(--radius-control)-2px)] font-display text-[11px] font-bold uppercase tracking-[0.04em] transition-colors ${
                    audience === a.key ? 'bg-accent text-on-accent' : 'text-fg-subtle hover:text-fg'
                  }`}
                >
                  {a.label}
                </button>
              ))}
            </div>
            <p className="text-caption text-fg-subtle">
              {AUDIENCES.find((a) => a.key === audience)?.hint}
            </p>
            {audience !== 'open' && gameKey ? (
              <PlayerPicker
                gameKey={gameKey}
                value={picked}
                onChange={setPicked}
                max={audience === 'direct' ? 1 : GROUP_MAX}
                label={audience === 'direct' ? 'Player' : 'Players'}
                helper={
                  audience === 'group'
                    ? 'Everyone you add gets a notification. Each can accept or decline.'
                    : undefined
                }
              />
            ) : null}
          </fieldset>

          <fieldset className="grid gap-4 sm:grid-cols-3">
            <legend className="mb-1 text-body-sm text-fg">When you will play</legend>
            <div>
              <label htmlFor={`${ids}-date`} className="mb-1 block text-caption text-fg-muted">
                Date
              </label>
              <input
                id={`${ids}-date`}
                type="date"
                value={date}
                onChange={(e) => setDate(e.target.value)}
                className="h-11 lg:h-10 w-full rounded-control border border-line bg-raised px-3 text-body text-fg focus:border-accent focus:outline-none"
              />
            </div>
            <div>
              <label htmlFor={`${ids}-time`} className="mb-1 block text-caption text-fg-muted">
                Start
              </label>
              <input
                id={`${ids}-time`}
                type="time"
                value={time}
                onChange={(e) => setTime(e.target.value)}
                aria-invalid={Boolean(startError) || undefined}
                aria-describedby={startError ? `${ids}-start-err` : undefined}
                className="h-11 lg:h-10 w-full rounded-control border border-line bg-raised px-3 text-body text-fg focus:border-accent focus:outline-none"
              />
            </div>
            <Select
              label="Window"
              value={String(duration)}
              options={DURATIONS.map((d) => ({ value: String(d.minutes), label: d.label }))}
              onChange={(v) => setDuration(Number(v))}
            />
            <div className="sm:col-span-3">
              <Select
                label="Open for"
                value={acceptWindow}
                options={windows.map((w) => ({
                  value: w.value,
                  label: w.value === 'until_start' ? 'Until it starts (max 24 hours)' : w.label,
                }))}
                onChange={(v) => setOpenFor(v as AcceptanceWindow)}
              />
              {closesLabel && !startError ? (
                <p className="mt-1 text-caption text-fg-muted">
                  Players can accept until {closesLabel}. After that it expires
                  {staked ? ' and your stake comes back' : ''}.
                </p>
              ) : null}
            </div>
            {startError ? (
              <p
                id={`${ids}-start-err`}
                className="flex items-center gap-1 text-caption text-loss sm:col-span-3"
              >
                <Icon name="alert-triangle" size={12} aria-hidden /> {startError}
              </p>
            ) : null}
          </fieldset>

          <div>
            <label htmlFor={`${ids}-rules`} className="mb-1 block text-body-sm text-fg">
              Rules <span className="text-fg-muted">(optional)</span>
            </label>
            <textarea
              id={`${ids}-rules`}
              value={rules}
              onChange={(e) => setRules(e.target.value)}
              rows={3}
              placeholder="e.g. Best of one. 6-minute halves. No pausing."
              aria-invalid={rulesTooLong || undefined}
              className="block w-full rounded-control border border-line bg-raised px-3 py-2.5 text-body text-fg placeholder:text-fg-subtle focus:border-accent focus:outline-none"
            />
            <p
              className={`mt-1 text-right text-caption tabular ${rulesTooLong ? 'text-loss' : 'text-fg-subtle'}`}
            >
              {[...rules].length}/{RULES_MAX}
            </p>
          </div>

          {canStake && staking ? (
            <div className="space-y-2 rounded-card border border-line bg-raised p-3">
              <Input
                label="Stake (each player)"
                inputMode="decimal"
                placeholder="0 for a free challenge"
                value={stakeText}
                onChange={(e) => setStakeText(e.target.value)}
                error={stakeError ?? undefined}
                helper={`Up to ${formatMinor(staking.capMinor)}. Available: ${formatMinor(staking.availableMinor)}.`}
              />
              {staked ? (
                <p className="text-body-sm text-fg">
                  You are staking {formatMinor(stakeMinor!)}. Platform fee{' '}
                  {formatMinor(terms.feeMinor)} ({formatBps(feeBps)} of the pot). If you win, you
                  receive {formatMinor(terms.winningsMinor)}.
                  {band ? <span className="text-fg-muted"> Band: {band.label}.</span> : null}
                </p>
              ) : (
                <p className="text-caption text-fg-muted">
                  Leave it empty for a free challenge. Ratings and reputation count either way.
                </p>
              )}
              {staked && staking.payoutHoldHours > 0 ? (
                <p className="text-caption text-fg-muted">
                  Winnings can be withdrawn {staking.payoutHoldHours} hours after the result, once
                  the dispute window has closed.
                </p>
              ) : null}
            </div>
          ) : (
            <div className="rounded-card border border-line bg-raised p-3">
              <div className="flex items-center justify-between">
                <span className="text-body-sm text-fg">Stake</span>
                <span className="font-display text-h3 font-black uppercase text-accent">Free</span>
              </div>
              <p className="mt-1 text-caption text-fg-muted">
                {staking?.reason
                  ? STAKING_CLOSED_COPY[staking.reason]
                  : 'All matches are free during the founding season. Ratings and reputation still count.'}
              </p>
              {staking?.reason === 'verify_identity' ? (
                <Link
                  href="/settings/identity"
                  className="mt-1 inline-block text-caption text-accent hover:underline"
                >
                  Verify your identity
                </Link>
              ) : null}
            </div>
          )}
        </div>
      ) : (
        <dl className="space-y-3 text-body-sm">
          {direct ? (
            <Row label="Opponent" value={direct.username} />
          ) : audience === 'group' ? (
            <Row
              label="Who can accept"
              value={`First of ${picked.length} to accept:\n${names.join(', ')}`}
            />
          ) : (
            <Row label="Who can accept" value="Anyone on the board" />
          )}
          <Row label="Game" value={`${game?.name} · ${format?.name}`} />
          {startsAt && endsAt ? (
            <Row
              label="Play"
              value={formatTimeWindow(startsAt.toISOString(), endsAt.toISOString())}
            />
          ) : null}
          {closesLabel ? <Row label="Open until" value={closesLabel} /> : null}
          <Row label="Stake" value={staked ? `${formatMinor(stakeMinor!)} each` : 'Free'} />
          {staked ? (
            <>
              <Row label="Platform fee" value={formatMinor(terms.feeMinor)} />
              <Row label="If you win" value={`You receive ${formatMinor(terms.winningsMinor)}`} />
            </>
          ) : null}
          <Row label="Rules" value={rules.trim() || 'Standard format rules'} />
          <p className="pt-2 text-caption text-fg-muted">
            Nobody can accept after {closesLabel ?? 'the start time'}. You can cancel it until
            someone accepts; cancelling after that costs reputation. If it is accepted, your other
            open challenges at the same time close automatically.
            {staked
              ? ' Your stake is held now and comes back if nobody accepts or you cancel first.'
              : ''}
          </p>
        </dl>
      )}
    </Sheet>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex justify-between gap-4 border-b border-line pb-2">
      <dt className="text-fg-muted">{label}</dt>
      <dd className="whitespace-pre-wrap text-right text-fg">{value}</dd>
    </div>
  );
}
