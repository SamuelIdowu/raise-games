'use client';

import { useMemo, useState } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { ApiError, tournamentsApi, type TournamentDetail } from '@raise/api-client';
import {
  Banner,
  Button,
  ButtonLink,
  EmptyState,
  Input,
  PageHeader,
  Sheet,
  SkeletonCard,
  StatCard,
  Tabs,
  tabPanelProps,
  useToast,
} from '@/components/ui';
import { AppPage, RailCard } from '@/components/app/AppPage';
import {
  BracketView,
  FORMAT_HELP,
  FORMAT_LABEL,
  StandingsTable,
  TournamentStatusChip,
  feeLabel,
  ordinal,
  useOrganizerStatus,
  useTournament,
} from '@/features/tournaments/tournament-kit';
import { formatDateTime, toLocalInput } from '@/lib/datetime';
import { formatBps, formatMinor } from '@/lib/money';
import { refresh } from '@/lib/use-api';
import { useNow } from '@/lib/use-now';

type Tab = 'bracket' | 'standings' | 'players' | 'rules';

export function TournamentClient() {
  const { id } = useParams<{ id: string }>();
  const { data: t, error, reload } = useTournament(id);
  const [tab, setTab] = useState<Tab | null>(null);

  const names = useMemo(
    () => new Map((t?.entries ?? []).map((e) => [e.userId, e.displayName ?? 'Player'])),
    [t?.entries],
  );
  const meUser = useMemo(() => {
    if (!t?.me) return null;
    return t.entries.find((e) => e.entryId === t.me!.entryId)?.userId ?? null;
  }, [t]);

  if (error && !t) {
    return (
      <Banner
        variant="system"
        action={
          <Button variant="ghost" onClick={reload}>
            Try again
          </Button>
        }
      >
        {error}
      </Banner>
    );
  }
  if (!t) {
    return (
      <div className="space-y-4" aria-busy="true">
        <SkeletonCard />
        <SkeletonCard />
      </div>
    );
  }

  const elimination = t.format === 'single_elim' || t.format === 'double_elim';
  const tabs: ReadonlyArray<{ key: Tab; label: string }> = [
    ...(t.bracket ? [{ key: 'bracket' as const, label: elimination ? 'Bracket' : 'Rounds' }] : []),
    ...(t.standings ? [{ key: 'standings' as const, label: 'Standings' }] : []),
    { key: 'players', label: `Players (${t.entries.length})` },
    { key: 'rules', label: 'Rules & prizes' },
  ];
  const active: Tab = tab && tabs.some((x) => x.key === tab) ? tab : tabs[0]!.key;

  return (
    <AppPage
      className="pb-24"
      header={
        <PageHeader
          eyebrow={
            <span>
              <Link href="/tournaments" className="hover:underline">
                Tournaments
              </Link>{' '}
              · {t.game.name} · {FORMAT_LABEL[t.format]}
            </span>
          }
          title={t.title}
          subtitle={`Hosted by ${t.organizer.displayName ?? 'RAISE'}`}
          action={<TournamentStatusChip status={t.status} />}
        />
      }
      rail={
        <>
          <PlayerPanel t={t} />
          {t.isOrganizer ? <OrganizerPanel t={t} /> : null}
        </>
      }
    >
      <StatusBanner t={t} />

      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <StatCard label="Entry fee" value={feeLabel(t)} />
        <StatCard
          label="Prize pool"
          value={t.entryFeeMinor > 0 ? formatMinor(t.prizePoolMinor, t.currency) : 'None'}
        />
        <StatCard label="Players" value={`${t.players}/${t.maxPlayers}`} />
        <StatCard label="Starts" value={formatDateTime(t.startsAt)} />
      </div>

      <Tabs
        items={tabs}
        value={active}
        onChange={setTab}
        idPrefix="tournament"
        aria-label="Tournament sections"
      />
      <div {...tabPanelProps('tournament', active)} className="space-y-4">
        {active === 'bracket' ? <BracketView t={t} names={names} me={meUser} /> : null}
        {active === 'standings' && t.standings ? (
          <StandingsTable
            rows={t.standings}
            names={names}
            points={t.format === 'round_robin' || t.format === 'swiss'}
            me={meUser}
          />
        ) : null}
        {active === 'players' ? <PlayersList t={t} me={meUser} /> : null}
        {active === 'rules' ? <RulesTab t={t} /> : null}
      </div>
    </AppPage>
  );
}

function StatusBanner({ t }: { t: TournamentDetail }) {
  if (t.status === 'cancelled') {
    return (
      <Banner variant="system">
        This tournament was cancelled{t.cancelReason ? `: ${t.cancelReason}` : '.'}
        {t.entryFeeMinor > 0 ? ' Entry fees were refunded.' : ''}
      </Banner>
    );
  }
  if (t.status === 'pending_review') {
    return (
      <Banner variant="system">
        This event is waiting for review by RAISE staff. Players can see it and join once it is
        approved. We will notify you.
      </Banner>
    );
  }
  if (t.status === 'draft' && t.reviewNote) {
    return <Banner variant="needs-action">Changes requested: {t.reviewNote}</Banner>;
  }
  if (t.status === 'completed') {
    const winner = t.entries.find((e) => e.finalPlace === 1);
    return (
      <Banner variant="system">
        Finished{winner ? `. Winner: ${winner.displayName ?? 'Player'}` : ''}.
        {t.entryFeeMinor > 0 && !t.settledAt
          ? ' Prizes are paid once any open disputes are decided.'
          : ''}
      </Banner>
    );
  }
  if (t.attentionReason) return <Banner variant="needs-action">{t.attentionReason}</Banner>;
  return null;
}

function useAction() {
  const { toast } = useToast();
  const [busy, setBusy] = useState<string | null>(null);
  const run = async (name: string, fn: () => Promise<unknown>, ok: string, id: string) => {
    setBusy(name);
    try {
      await fn();
      toast({ title: ok });
      refresh(`tournaments:detail:${id}`);
      refresh('tournaments:list');
    } catch (e) {
      const balance = e instanceof ApiError && e.reason === 'insufficient_balance';
      toast({
        title: balance ? 'Top up your wallet to join' : 'That did not work',
        description: e instanceof Error ? e.message : undefined,
        variant: 'error',
      });
    } finally {
      setBusy(null);
    }
  };
  return { busy, run };
}

function PlayerPanel({ t }: { t: TournamentDetail }) {
  const { busy, run } = useAction();
  const now = useNow();
  const regOpen =
    t.status === 'registration_open' &&
    now >= Date.parse(t.registrationOpensAt) &&
    now < Date.parse(t.registrationClosesAt);
  const me = t.me;
  const canLeave =
    !!me &&
    (t.status === 'registration_open' || t.status === 'check_in') &&
    now < Date.parse(t.startsAt);
  const checkInWindow =
    t.scheduleMode === 'fixed_start' &&
    !!t.checkInMinutes &&
    now >= Date.parse(t.startsAt) - t.checkInMinutes * 60_000 &&
    now < Date.parse(t.startsAt);

  return (
    <RailCard title="Your entry">
      {me ? (
        <div className="space-y-3 text-body-sm">
          <p className="text-fg">
            {me.status === 'registered' && 'You are registered.'}
            {me.status === 'checked_in' && 'You are checked in.'}
            {me.status === 'eliminated' && 'You are out of this one.'}
            {me.status === 'disqualified' && 'You were disqualified.'}
            {me.status === 'finished' &&
              `You finished ${me.finalPlace ? ordinal(me.finalPlace) : ''}.`}
            {me.seed ? ` Seed ${me.seed}.` : ''}
          </p>
          {me.prizeMinor ? (
            <p className="font-medium text-fg">Prize: {formatMinor(me.prizeMinor, t.currency)}</p>
          ) : null}
          {me.nextMatchId ? (
            <ButtonLink href={`/matches/${me.nextMatchId}`} fullWidth>
              Go to your match
            </ButtonLink>
          ) : null}
          {checkInWindow && me.status === 'registered' ? (
            <Button
              fullWidth
              loading={busy === 'checkin'}
              onClick={() =>
                void run('checkin', () => tournamentsApi.checkIn(t.id), 'Checked in', t.id)
              }
            >
              Check in
            </Button>
          ) : null}
          {canLeave ? (
            <Button
              variant="ghost"
              fullWidth
              loading={busy === 'withdraw'}
              onClick={() =>
                void run(
                  'withdraw',
                  () => tournamentsApi.withdraw(t.id),
                  t.entryFeeMinor > 0
                    ? 'Withdrawn. Your entry fee is back in your wallet.'
                    : 'Withdrawn',
                  t.id,
                )
              }
            >
              Withdraw
            </Button>
          ) : null}
        </div>
      ) : regOpen ? (
        <div className="space-y-3 text-body-sm">
          <p className="text-fg-subtle">
            {t.entryFeeMinor > 0
              ? `Joining holds ${feeLabel(t)} from your wallet. You get it back if you withdraw before the start or the event is cancelled.`
              : 'Free to join.'}
          </p>
          <Button
            fullWidth
            loading={busy === 'register'}
            disabled={t.players >= t.maxPlayers}
            onClick={() =>
              void run('register', () => tournamentsApi.register(t.id), 'You are in', t.id)
            }
          >
            {t.players >= t.maxPlayers ? 'Full' : `Join · ${feeLabel(t)}`}
          </Button>
          <p className="text-fg-subtle">
            Registration closes {formatDateTime(t.registrationClosesAt)}.
          </p>
        </div>
      ) : (
        <p className="text-body-sm text-fg-subtle">
          {t.status === 'registration_open'
            ? `Registration opens ${formatDateTime(t.registrationOpensAt)}.`
            : 'Registration is closed.'}
        </p>
      )}
    </RailCard>
  );
}

function OrganizerPanel({ t }: { t: TournamentDetail }) {
  const { busy, run } = useAction();
  const [cancelOpen, setCancelOpen] = useState(false);
  const [dq, setDq] = useState<string | null>(null);
  const [reason, setReason] = useState('');
  const [datesOpen, setDatesOpen] = useState(false);
  const skipsReview = useOrganizerStatus().data?.skipsReview ?? false;
  const reviewed = t.entryFeeMinor > 0 && !skipsReview;
  const now = useNow();
  const finished = t.status === 'completed' || t.status === 'cancelled';
  const canStart =
    (t.status === 'registration_open' || t.status === 'check_in') &&
    now >= Date.parse(t.registrationClosesAt);

  return (
    <RailCard title="Organizer">
      <div className="space-y-3 text-body-sm">
        {t.status === 'draft' ? (
          <>
            <p className="text-fg-subtle">
              {reviewed
                ? 'Submit when the details are final. Events with an entry fee are reviewed first.'
                : 'Publish when the details are final. Players can join straight away.'}
            </p>
            <Button fullWidth variant="outline" onClick={() => setDatesOpen(true)}>
              Change dates
            </Button>
            <Button
              fullWidth
              loading={busy === 'submit'}
              onClick={() =>
                void run('submit', () => tournamentsApi.submit(t.id), 'Submitted', t.id)
              }
            >
              {reviewed ? 'Submit for review' : 'Publish tournament'}
            </Button>
          </>
        ) : null}
        {canStart ? (
          <Button
            fullWidth
            loading={busy === 'start'}
            onClick={() =>
              void run('start', () => tournamentsApi.start(t.id), 'Bracket started', t.id)
            }
          >
            Start now
          </Button>
        ) : null}
        {t.status === 'registration_open' || t.status === 'check_in' ? (
          <p className="text-fg-subtle">Starts automatically at {formatDateTime(t.startsAt)}.</p>
        ) : null}
        {t.status === 'in_progress' ? (
          <p className="text-fg-subtle">
            Results come from the match rooms. Disputes go to RAISE moderators. You can remove a
            player who breaks the rules from the Players tab.
          </p>
        ) : null}
        {!finished ? (
          <Button variant="danger" fullWidth onClick={() => setCancelOpen(true)}>
            Cancel tournament
          </Button>
        ) : null}
      </div>
      {datesOpen ? <DatesSheet t={t} onClose={() => setDatesOpen(false)} /> : null}

      {t.status === 'in_progress' || t.status === 'registration_open' || t.status === 'check_in' ? (
        <details className="text-body-sm">
          <summary className="cursor-pointer text-fg-subtle">Remove a player</summary>
          <ul className="mt-2 space-y-1">
            {t.entries
              .filter((e) => ['registered', 'checked_in'].includes(e.status))
              .map((e) => (
                <li key={e.entryId} className="flex items-center justify-between gap-2">
                  <span className="truncate">{e.displayName ?? 'Player'}</span>
                  <Button size="sm" variant="ghost" onClick={() => setDq(e.userId)}>
                    Remove
                  </Button>
                </li>
              ))}
          </ul>
        </details>
      ) : null}

      <Sheet
        open={cancelOpen || dq !== null}
        onClose={() => {
          setCancelOpen(false);
          setDq(null);
          setReason('');
        }}
        title={dq ? 'Remove player' : 'Cancel tournament'}
        footer={
          <Button
            variant="danger"
            fullWidth
            disabled={reason.trim().length < 3}
            loading={busy === 'cancel' || busy === 'dq'}
            onClick={() => {
              const r = reason.trim();
              if (dq) {
                void run(
                  'dq',
                  () => tournamentsApi.disqualify(t.id, dq, r),
                  'Player removed',
                  t.id,
                ).then(() => setDq(null));
              } else {
                void run(
                  'cancel',
                  () => tournamentsApi.cancel(t.id, r),
                  'Tournament cancelled',
                  t.id,
                ).then(() => setCancelOpen(false));
              }
            }}
          >
            {dq ? 'Remove' : 'Cancel tournament'}
          </Button>
        }
      >
        <div className="space-y-3 text-body-sm">
          <p className="text-fg-subtle">
            {dq
              ? t.status === 'in_progress'
                ? 'Their opponents win their open matches. Their entry fee stays in the prize pool.'
                : 'They are removed and their entry fee is refunded.'
              : 'Every player is told and every entry fee is refunded. This cannot be undone.'}
          </p>
          <label className="flex flex-col gap-2">
            <span className="font-medium text-fg">Reason (players see this)</span>
            <textarea
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              rows={3}
              maxLength={500}
              className="rounded-control border border-line-strong bg-surface p-3 text-body text-fg focus:border-accent focus:outline-none"
            />
          </label>
        </div>
      </Sheet>
    </RailCard>
  );
}

/** Moves a draft's dates, for one that was sent back or whose registration has passed. */
function DatesSheet({ t, onClose }: { t: TournamentDetail; onClose: () => void }) {
  const { toast } = useToast();
  const [busy, setBusy] = useState(false);
  const [opens, setOpens] = useState(() => toLocalInput(new Date(t.registrationOpensAt)));
  const [closes, setCloses] = useState(() => toLocalInput(new Date(t.registrationClosesAt)));
  const [starts, setStarts] = useState(() => toLocalInput(new Date(t.startsAt)));

  const save = async () => {
    setBusy(true);
    try {
      await tournamentsApi.update(t.id, {
        registrationOpensAt: new Date(opens).toISOString(),
        registrationClosesAt: new Date(closes).toISOString(),
        startsAt: new Date(starts).toISOString(),
      });
      refresh(`tournaments:detail:${t.id}`);
      refresh('tournaments:list');
      toast({ title: 'Dates saved', variant: 'status' });
      onClose();
    } catch (e) {
      toast({
        title: 'Could not save the dates',
        description: e instanceof Error ? e.message : undefined,
        variant: 'error',
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Sheet
      open
      onClose={onClose}
      title="Change dates"
      footer={
        <Button
          fullWidth
          loading={busy}
          disabled={!opens || !closes || !starts}
          onClick={() => void save()}
        >
          Save dates
        </Button>
      }
    >
      <div className="space-y-4">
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
    </Sheet>
  );
}

function PlayersList({ t, me }: { t: TournamentDetail; me: string | null }) {
  if (t.entries.length === 0) {
    return <EmptyState pixel="crown" title="No players yet" description="Be the first to join." />;
  }
  return (
    <ol className="divide-y divide-line rounded-card border border-line">
      {t.entries.map((e) => (
        <li
          key={e.entryId}
          className="flex items-center justify-between gap-3 px-4 py-3 text-body-sm"
        >
          <div className="flex min-w-0 items-center gap-3">
            <span className="w-8 text-fg-subtle tabular-nums">{e.seed ?? '·'}</span>
            <Link
              href={`/profile/${e.userId}`}
              className="truncate hover:text-accent hover:underline"
            >
              {e.displayName ?? 'Player'}
              {e.userId === me ? <span className="ml-1 text-fg-subtle">(you)</span> : null}
            </Link>
          </div>
          <span className="shrink-0 text-fg-subtle">
            {e.finalPlace ? ordinal(e.finalPlace) : e.status.replace('_', ' ')}
            {e.prizeMinor ? ` · ${formatMinor(e.prizeMinor, t.currency)}` : ''}
          </span>
        </li>
      ))}
    </ol>
  );
}

function RulesTab({ t }: { t: TournamentDetail }) {
  const cfg = t.formatConfig;
  const schedule =
    t.scheduleMode === 'round_deadline'
      ? `Each match has ${t.roundHours} hours to be played and reported. Agree a time with your opponent in the match chat.`
      : `Matches start on fixed slots every ${t.roundHours} hours from the start time.${t.checkInMinutes ? ` Check in during the ${t.checkInMinutes} minutes before the start, or you are dropped and refunded.` : ''}`;
  return (
    <div className="space-y-6 text-body-sm">
      {t.description ? <p className="whitespace-pre-line text-fg">{t.description}</p> : null}
      <section className="space-y-2">
        <h3 className="eyebrow">Format</h3>
        <p className="text-fg">
          {FORMAT_LABEL[t.format]}. {FORMAT_HELP[t.format]}
          {cfg.bestOf && cfg.bestOf > 1 ? ` Every match is best of ${cfg.bestOf}.` : ''}
          {cfg.thirdPlaceMatch ? ' There is a match for third place.' : ''}
          {t.format === 'swiss' && cfg.swissRounds ? ` ${cfg.swissRounds} rounds.` : ''}
        </p>
        {t.format === 'single_elim' || t.format === 'double_elim' ? (
          <p className="text-fg-subtle">
            A drawn game is replayed. If neither player reports by the deadline, both forfeit.
          </p>
        ) : (
          <p className="text-fg-subtle">
            If neither player reports by the deadline, both take a loss.
          </p>
        )}
      </section>
      <section className="space-y-2">
        <h3 className="eyebrow">Schedule</h3>
        <p className="text-fg">{schedule}</p>
      </section>
      {t.rules ? (
        <section className="space-y-2">
          <h3 className="eyebrow">Match rules</h3>
          <p className="whitespace-pre-line text-fg">{t.rules}</p>
        </section>
      ) : null}
      <section className="space-y-2">
        <h3 className="eyebrow">Prizes</h3>
        {t.entryFeeMinor > 0 ? (
          <>
            <ul className="space-y-1">
              {t.prizeTable.map((p) => (
                <li key={p.place} className="flex justify-between">
                  <span>{ordinal(p.place)} place</span>
                  <span className="tabular-nums text-fg">{formatBps(p.bps)} of the pool</span>
                </li>
              ))}
            </ul>
            <p className="text-fg-subtle">
              The pool is every entry fee minus the platform fee. Prizes reach your wallet as
              pending and become withdrawable once the dispute window closes. Tied players share the
              prizes for the places they cover.
            </p>
          </>
        ) : (
          <p className="text-fg-subtle">This is a free event with no cash prizes.</p>
        )}
      </section>
    </div>
  );
}
