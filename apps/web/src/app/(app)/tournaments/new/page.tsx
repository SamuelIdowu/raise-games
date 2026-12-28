'use client';

import { useEffect, useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import {
  ApiError,
  gamesApi,
  tournamentsApi,
  type CreateTournamentRequest,
  type Game,
  type PrizeShare,
  type TournamentFormat,
  type TournamentScheduleMode,
} from '@raise/api-client';
import {
  Banner,
  Button,
  ButtonLink,
  EmptyState,
  Input,
  PageHeader,
  Select,
  useToast,
} from '@/components/ui';
import { AppPage, RailCard } from '@/components/app/AppPage';
import { useGame } from '@/components/shell/GameProvider';
import {
  FORMAT_HELP,
  FORMAT_LABEL,
  ordinal,
  useOrganizerStatus,
} from '@/features/tournaments/tournament-kit';
import { cn } from '@/lib/cn';
import { toLocalInput } from '@/lib/datetime';
import { formatMinor, parseMajorToMinor } from '@/lib/money';
import { refresh } from '@/lib/use-api';

const PRESETS: ReadonlyArray<{ label: string; table: PrizeShare[] }> = [
  { label: 'Winner takes all', table: [{ place: 1, bps: 10_000 }] },
  {
    label: '70 / 30',
    table: [
      { place: 1, bps: 7000 },
      { place: 2, bps: 3000 },
    ],
  },
  {
    label: '50 / 30 / 20',
    table: [
      { place: 1, bps: 5000 },
      { place: 2, bps: 3000 },
      { place: 3, bps: 2000 },
    ],
  },
  {
    label: '40 / 25 / 15 / 10 / 10',
    table: [
      { place: 1, bps: 4000 },
      { place: 2, bps: 2500 },
      { place: 3, bps: 1500 },
      { place: 4, bps: 1000 },
      { place: 5, bps: 1000 },
    ],
  },
];

/** datetime-local value for now + hours, in the browser's time zone. */
function localIn(hours: number): string {
  const d = new Date(Date.now() + hours * 3600_000);
  d.setMinutes(0, 0, 0);
  return toLocalInput(d);
}

const toIso = (local: string) => new Date(local).toISOString();

export default function NewTournamentPage() {
  const router = useRouter();
  const { toast } = useToast();
  const { currentGame } = useGame();
  const organizer = useOrganizerStatus();
  const [games, setGames] = useState<Game[]>([]);
  const [gameKey, setGameKey] = useState<string>(currentGame);
  const [formatKey, setFormatKey] = useState('');
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [rules, setRules] = useState('');
  const [format, setFormat] = useState<TournamentFormat>('single_elim');
  const [bestOf, setBestOf] = useState<1 | 3 | 5>(1);
  const [thirdPlace, setThirdPlace] = useState(false);
  const [gfReset, setGfReset] = useState(true);
  const [legs, setLegs] = useState<1 | 2>(1);
  const [swissRounds, setSwissRounds] = useState('');
  const [seeding, setSeeding] = useState<'rating' | 'random'>('rating');
  const [scheduleMode, setScheduleMode] = useState<TournamentScheduleMode>('round_deadline');
  const [roundHours, setRoundHours] = useState('24');
  const [checkInMinutes, setCheckInMinutes] = useState('30');
  const [minPlayers, setMinPlayers] = useState('4');
  const [maxPlayers, setMaxPlayers] = useState('16');
  const [fee, setFee] = useState('0');
  const [prizeTable, setPrizeTable] = useState<PrizeShare[]>(PRESETS[1]!.table);
  const [opens, setOpens] = useState(() => localIn(0));
  const [closes, setCloses] = useState(() => localIn(72));
  const [starts, setStarts] = useState(() => localIn(74));
  const [problems, setProblems] = useState<string[]>([]);
  const [busy, setBusy] = useState<'draft' | 'submit' | null>(null);

  useEffect(() => {
    gamesApi
      .list()
      .then(setGames)
      .catch(() => setGames([]));
  }, []);
  const game = games.find((g) => g.key === gameKey) ?? games[0];
  // The chosen match format, or the game's first one when the game changes.
  const effectiveFormatKey = game?.formats.some((f) => f.key === formatKey)
    ? formatKey
    : (game?.formats[0]?.key ?? '');

  const feeMinor = parseMajorToMinor(fee) ?? -1;
  // Matches needsReview() on the API: only paid events hosted by players wait for staff.
  const reviewed = feeMinor > 0 && !organizer.data?.skipsReview;
  const elimination = format === 'single_elim' || format === 'double_elim';
  const prizeSum = prizeTable.reduce((s, p) => s + p.bps, 0);
  const estPool = feeMinor > 0 ? feeMinor * Number(maxPlayers || 0) : 0;

  const body = useMemo((): CreateTournamentRequest | null => {
    if (!game || !effectiveFormatKey) return null;
    return {
      gameKey: game.key,
      formatKey: effectiveFormatKey,
      title: title.trim(),
      description,
      rules,
      format,
      formatConfig: {
        seeding,
        ...(elimination ? { bestOf } : {}),
        ...(format === 'single_elim' ? { thirdPlaceMatch: thirdPlace } : {}),
        ...(format === 'double_elim' ? { grandFinalReset: gfReset } : {}),
        ...(format === 'round_robin' ? { legs } : {}),
        ...(format === 'swiss' && swissRounds ? { swissRounds: Number(swissRounds) } : {}),
      },
      scheduleMode,
      roundHours: Number(roundHours),
      ...(scheduleMode === 'fixed_start' ? { checkInMinutes: Number(checkInMinutes) } : {}),
      minPlayers: Number(minPlayers),
      maxPlayers: Number(maxPlayers),
      entryFeeMinor: Math.max(0, feeMinor),
      currency: 'NGN',
      prizeTable,
      registrationOpensAt: toIso(opens),
      registrationClosesAt: toIso(closes),
      startsAt: toIso(starts),
    };
  }, [
    game,
    effectiveFormatKey,
    title,
    description,
    rules,
    format,
    seeding,
    elimination,
    bestOf,
    thirdPlace,
    gfReset,
    legs,
    swissRounds,
    scheduleMode,
    roundHours,
    checkInMinutes,
    minPlayers,
    maxPlayers,
    feeMinor,
    prizeTable,
    opens,
    closes,
    starts,
  ]);

  const save = async (andSubmit: boolean) => {
    if (!body) return;
    setBusy(andSubmit ? 'submit' : 'draft');
    setProblems([]);
    try {
      const { id } = await tournamentsApi.create(body);
      if (andSubmit) {
        const { status } = await tournamentsApi.submit(id);
        toast({
          title: status === 'pending_review' ? 'Sent for review' : 'Tournament published',
          description:
            status === 'pending_review'
              ? 'RAISE staff check events with an entry fee. Follow it in Tournaments, Hosting.'
              : 'Players can find it in Tournaments, Open.',
        });
      } else {
        toast({ title: 'Draft saved' });
      }
      refresh('tournaments:list');
      router.push(`/tournaments/${id}`);
    } catch (e) {
      // The API explains every problem with the draft in one message.
      if (e instanceof ApiError && e.status === 400) setProblems([e.message]);
      toast({
        title: 'Could not save the tournament',
        description: e instanceof Error ? e.message : undefined,
        variant: 'error',
      });
    } finally {
      setBusy(null);
    }
  };

  if (organizer.data && !organizer.data.canHost) {
    return (
      <EmptyState
        pixel="crown"
        eyebrow="Hosting"
        title="Hosting isn’t open yet"
        description="Players can’t host tournaments right now. You can still join one from the Tournaments page."
        action={<ButtonLink href="/tournaments">Back to tournaments</ButtonLink>}
      />
    );
  }

  const field =
    'rounded-control border border-line-strong bg-surface p-3 text-body text-fg focus:border-accent focus:outline-none';

  return (
    <AppPage
      className="pb-24"
      header={
        <PageHeader
          eyebrow="Host"
          title="New tournament"
          subtitle="Set the format and schedule, the entry fee and how the prize pool is split. You can save a draft and come back."
        />
      }
      rail={
        <RailCard title="Summary">
          <dl className="space-y-2 text-body-sm">
            <div className="flex justify-between gap-2">
              <dt className="text-fg-subtle">Format</dt>
              <dd className="text-fg">{FORMAT_LABEL[format]}</dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-fg-subtle">Entry fee</dt>
              <dd className="text-fg">{feeMinor > 0 ? formatMinor(feeMinor) : 'Free'}</dd>
            </div>
            {feeMinor > 0 ? (
              <div className="flex justify-between gap-2">
                <dt className="text-fg-subtle">Pool if full</dt>
                <dd className="text-fg">{formatMinor(estPool)} before fee</dd>
              </div>
            ) : null}
          </dl>
          <p className="text-body-sm text-fg-subtle">
            Results, no-shows and disputes work like any RAISE match. Moderators decide disputes,
            not organizers.
          </p>
        </RailCard>
      }
    >
      {problems.length > 0 ? (
        <Banner variant="needs-action">
          <ul className="list-disc space-y-1 pl-4">
            {problems.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
        </Banner>
      ) : null}

      <section className="space-y-4">
        <h2 className="eyebrow">Basics</h2>
        <Input
          label="Title"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          maxLength={80}
          placeholder="Campus Cup — December"
        />
        <div className="grid gap-4 md:grid-cols-2">
          <Select
            label="Game"
            value={game?.key ?? ''}
            onChange={setGameKey}
            options={games.map((g) => ({ value: g.key, label: g.name }))}
          />
          <Select
            label="Match format"
            value={effectiveFormatKey}
            onChange={setFormatKey}
            options={(game?.formats ?? []).map((f) => ({ value: f.key, label: f.name }))}
          />
        </div>
        <label className="flex flex-col gap-2 text-body-sm">
          <span className="font-medium text-fg">Description</span>
          <textarea
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            rows={3}
            maxLength={2000}
            className={field}
          />
        </label>
        <label className="flex flex-col gap-2 text-body-sm">
          <span className="font-medium text-fg">Match rules</span>
          <textarea
            value={rules}
            onChange={(e) => setRules(e.target.value)}
            rows={3}
            maxLength={4000}
            className={field}
            placeholder="Match length, teams allowed, what to do on a disconnect…"
          />
        </label>
      </section>

      <section className="space-y-4">
        <h2 className="eyebrow">Format</h2>
        <div className="grid gap-3 md:grid-cols-2" role="radiogroup" aria-label="Tournament format">
          {(Object.keys(FORMAT_LABEL) as TournamentFormat[]).map((f) => (
            <button
              key={f}
              type="button"
              role="radio"
              aria-checked={format === f}
              onClick={() => setFormat(f)}
              className={cn(
                'surface-card rounded-card p-4 text-left transition-colors',
                format === f ? 'border-accent ring-1 ring-accent' : 'hover:border-line-strong',
              )}
            >
              <p className="font-display text-[11px] font-bold uppercase tracking-[0.06em] text-fg">
                {FORMAT_LABEL[f]}
              </p>
              <p className="mt-1 text-body-sm text-fg-subtle">{FORMAT_HELP[f]}</p>
            </button>
          ))}
        </div>
        <div className="grid gap-4 md:grid-cols-3">
          {elimination ? (
            <Select
              label="Games per match"
              value={String(bestOf)}
              onChange={(v) => setBestOf(Number(v) as 1 | 3 | 5)}
              options={[
                { value: '1', label: 'Single game' },
                { value: '3', label: 'Best of 3' },
                { value: '5', label: 'Best of 5' },
              ]}
            />
          ) : null}
          {format === 'round_robin' ? (
            <Select
              label="Legs"
              value={String(legs)}
              onChange={(v) => setLegs(Number(v) as 1 | 2)}
              options={[
                { value: '1', label: 'Play everyone once' },
                { value: '2', label: 'Home and away' },
              ]}
            />
          ) : null}
          {format === 'swiss' ? (
            <Input
              label="Rounds"
              type="number"
              min={1}
              max={20}
              value={swissRounds}
              onChange={(e) => setSwissRounds(e.target.value)}
              helper="Blank: enough rounds to find a clear winner"
            />
          ) : null}
          <Select
            label="Seeding"
            value={seeding}
            onChange={(v) => setSeeding(v as 'rating' | 'random')}
            options={[
              { value: 'rating', label: 'By rating' },
              { value: 'random', label: 'Random draw' },
            ]}
          />
        </div>
        {format === 'single_elim' ? (
          <label className="flex items-center gap-2 text-body-sm">
            <input
              type="checkbox"
              checked={thirdPlace}
              onChange={(e) => setThirdPlace(e.target.checked)}
            />
            Play a match for third place
          </label>
        ) : null}
        {format === 'double_elim' ? (
          <label className="flex items-center gap-2 text-body-sm">
            <input
              type="checkbox"
              checked={gfReset}
              onChange={(e) => setGfReset(e.target.checked)}
            />
            Grand-final reset (the losers-bracket winner must win twice)
          </label>
        ) : null}
      </section>

      <section className="space-y-4">
        <h2 className="eyebrow">Schedule</h2>
        <div className="grid gap-3 md:grid-cols-2" role="radiogroup" aria-label="Scheduling">
          {(
            [
              [
                'round_deadline',
                'Deadlines',
                'Players arrange their own time. Each match must be played within the round length.',
              ],
              [
                'fixed_start',
                'Fixed start times',
                'Every match starts on a set slot. Players check in before the event starts.',
              ],
            ] as const
          ).map(([mode, label, help]) => (
            <button
              key={mode}
              type="button"
              role="radio"
              aria-checked={scheduleMode === mode}
              onClick={() => setScheduleMode(mode)}
              className={cn(
                'surface-card rounded-card p-4 text-left',
                scheduleMode === mode
                  ? 'border-accent ring-1 ring-accent'
                  : 'hover:border-line-strong',
              )}
            >
              <p className="font-display text-[11px] font-bold uppercase tracking-[0.06em] text-fg">
                {label}
              </p>
              <p className="mt-1 text-body-sm text-fg-subtle">{help}</p>
            </button>
          ))}
        </div>
        <div className="grid gap-4 md:grid-cols-3">
          <Input
            label={scheduleMode === 'round_deadline' ? 'Hours per match' : 'Hours between slots'}
            type="number"
            min={1}
            max={336}
            value={roundHours}
            onChange={(e) => setRoundHours(e.target.value)}
          />
          {scheduleMode === 'fixed_start' ? (
            <Input
              label="Check-in opens (minutes before)"
              type="number"
              min={5}
              max={1440}
              value={checkInMinutes}
              onChange={(e) => setCheckInMinutes(e.target.value)}
            />
          ) : null}
        </div>
        <div className="grid gap-4 md:grid-cols-3">
          <Input
            label="Registration opens"
            type="datetime-local"
            value={opens}
            onChange={(e) => setOpens(e.target.value)}
          />
          <Input
            label="Registration closes"
            type="datetime-local"
            value={closes}
            onChange={(e) => setCloses(e.target.value)}
          />
          <Input
            label="Starts"
            type="datetime-local"
            value={starts}
            onChange={(e) => setStarts(e.target.value)}
          />
        </div>
      </section>

      <section className="space-y-4">
        <h2 className="eyebrow">Players and prizes</h2>
        <div className="grid gap-4 md:grid-cols-3">
          <Input
            label="Minimum players"
            type="number"
            min={2}
            max={256}
            value={minPlayers}
            onChange={(e) => setMinPlayers(e.target.value)}
            helper="Fewer at the start cancels and refunds"
          />
          <Input
            label="Maximum players"
            type="number"
            min={2}
            max={256}
            value={maxPlayers}
            onChange={(e) => setMaxPlayers(e.target.value)}
          />
          <Input
            label="Entry fee (₦)"
            inputMode="decimal"
            value={fee}
            onChange={(e) => setFee(e.target.value)}
            error={feeMinor < 0 ? 'Enter an amount like 500 or 1,500.00' : undefined}
            helper="0 for a free event"
          />
        </div>
        {feeMinor > 0 ? (
          <div className="space-y-3">
            <p className="text-body-sm font-medium text-fg">Prize split</p>
            <div className="flex flex-wrap gap-2">
              {PRESETS.map((p) => (
                <Button
                  key={p.label}
                  size="sm"
                  variant={
                    JSON.stringify(p.table) === JSON.stringify(prizeTable) ? 'primary' : 'outline'
                  }
                  onClick={() => setPrizeTable(p.table)}
                >
                  {p.label}
                </Button>
              ))}
            </div>
            <ul className="space-y-2">
              {prizeTable.map((p, i) => (
                <li key={p.place} className="flex items-center gap-3 text-body-sm">
                  <span className="w-16">{ordinal(p.place)}</span>
                  <input
                    type="number"
                    min={1}
                    max={100}
                    value={p.bps / 100}
                    aria-label={`${ordinal(p.place)} place share in percent`}
                    onChange={(e) =>
                      setPrizeTable((t) =>
                        t.map((x, j) =>
                          j === i ? { ...x, bps: Math.round(Number(e.target.value) * 100) } : x,
                        ),
                      )
                    }
                    className="h-10 w-24 rounded-control border border-line-strong bg-surface px-3 text-fg"
                  />
                  <span className="text-fg-subtle">%</span>
                </li>
              ))}
            </ul>
            <div className="flex gap-2">
              <Button
                size="sm"
                variant="ghost"
                onClick={() => setPrizeTable((t) => [...t, { place: t.length + 1, bps: 0 }])}
              >
                Add a place
              </Button>
              {prizeTable.length > 1 ? (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => setPrizeTable((t) => t.slice(0, -1))}
                >
                  Remove last
                </Button>
              ) : null}
            </div>
            <p className={cn('text-body-sm', prizeSum === 10_000 ? 'text-fg-subtle' : 'text-loss')}>
              Total {prizeSum / 100}% {prizeSum === 10_000 ? '' : '(must be 100%)'}
            </p>
          </div>
        ) : null}
      </section>

      <p className="text-body-sm text-fg-muted">
        {reviewed
          ? 'Events with an entry fee are checked by RAISE staff before players can join. We will notify you.'
          : 'Your event opens as soon as you publish it.'}
      </p>
      <div className="flex flex-wrap gap-3">
        <Button
          loading={busy === 'submit'}
          disabled={!body || !title.trim() || busy !== null}
          onClick={() => void save(true)}
        >
          {reviewed ? 'Submit for review' : 'Publish tournament'}
        </Button>
        <Button
          variant="secondary"
          loading={busy === 'draft'}
          disabled={!body || !title.trim() || busy !== null}
          onClick={() => void save(false)}
        >
          Save draft
        </Button>
      </div>
    </AppPage>
  );
}
