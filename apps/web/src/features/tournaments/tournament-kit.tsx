'use client';

import Link from 'next/link';
import {
  organizersApi,
  tournamentsApi,
  type BracketNodeView,
  type StandingRow,
  type TournamentDetail,
  type TournamentFormat,
  type TournamentStatus,
  type TournamentSummary,
  type TournamentView,
} from '@raise/api-client';
import { StatusChip, type StatusChipVariant } from '@/components/ui';
import { cn } from '@/lib/cn';
import { formatDateTime } from '@/lib/datetime';
import { formatMinor } from '@/lib/money';
import { useApi } from '@/lib/use-api';

// ------------------------------------------------------------------ labels

export const FORMAT_LABEL: Record<TournamentFormat, string> = {
  single_elim: 'Single elimination',
  double_elim: 'Double elimination',
  round_robin: 'Round robin',
  swiss: 'Swiss',
};

export const FORMAT_HELP: Record<TournamentFormat, string> = {
  single_elim: 'Lose once and you are out. Fast, best for big fields.',
  double_elim: 'Two losses to go out, through a losers bracket. Everyone plays at least twice.',
  round_robin: 'Everyone plays everyone. Ranked by points: win 3, draw 1. Up to 32 players.',
  swiss: 'A set number of rounds against players on similar points. No one is knocked out.',
};

const STATUS: Record<TournamentStatus, { label: string; variant: StatusChipVariant }> = {
  draft: { label: 'Draft', variant: 'muted' },
  pending_review: { label: 'In review', variant: 'neutral' },
  registration_open: { label: 'Registration open', variant: 'accent' },
  check_in: { label: 'Check-in open', variant: 'accent' },
  in_progress: { label: 'Live', variant: 'win' },
  completed: { label: 'Finished', variant: 'neutral' },
  cancelled: { label: 'Cancelled', variant: 'loss' },
};

export function TournamentStatusChip({ status }: { status: TournamentStatus }) {
  const s = STATUS[status];
  return <StatusChip label={s.label} variant={s.variant} />;
}

export function feeLabel(t: Pick<TournamentSummary, 'entryFeeMinor' | 'currency'>): string {
  return t.entryFeeMinor > 0 ? formatMinor(t.entryFeeMinor, t.currency) : 'Free';
}

export function ordinal(n: number): string {
  const s = ['th', 'st', 'nd', 'rd'];
  const v = n % 100;
  return `${n}${s[(v - 20) % 10] ?? s[v] ?? s[0]}`;
}

// ------------------------------------------------------------------ data

export function useTournaments(view: TournamentView, game?: string) {
  return useApi(`tournaments:list:${view}:${game ?? ''}`, () =>
    tournamentsApi.list({ view, game, limit: 30 }),
  );
}

export function useTournament(id: string | null) {
  return useApi<TournamentDetail>(id ? `tournaments:detail:${id}` : null, () =>
    tournamentsApi.get(id!),
  );
}

export function useOrganizerStatus() {
  return useApi('tournaments:organizer', () => organizersApi.me(), { maxAgeMs: 60_000 });
}

// ------------------------------------------------------------------ card

export function TournamentCard({ t }: { t: TournamentSummary }) {
  const full = t.players >= t.maxPlayers;
  return (
    <Link
      href={`/tournaments/${t.id}`}
      className="surface-card group flex flex-col gap-4 rounded-card p-5 transition-colors hover:border-accent focus-visible:outline-2 focus-visible:outline-accent"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <p className="eyebrow">
            {t.game.name} · {FORMAT_LABEL[t.format]}
          </p>
          <h3 className="truncate font-display text-mk-h4 uppercase text-fg group-hover:text-accent">
            {t.title}
          </h3>
        </div>
        <TournamentStatusChip status={t.status} />
      </div>
      <dl className="grid grid-cols-3 gap-3 text-body-sm">
        <div>
          <dt className="text-fg-subtle">Entry</dt>
          <dd className="font-medium text-fg">{feeLabel(t)}</dd>
        </div>
        <div>
          <dt className="text-fg-subtle">Players</dt>
          <dd className="font-medium text-fg">
            {t.players}/{t.maxPlayers}
            {full ? <span className="ml-1 text-fg-subtle">full</span> : null}
          </dd>
        </div>
        <div>
          <dt className="text-fg-subtle">Starts</dt>
          <dd className="font-medium text-fg">{formatDateTime(t.startsAt)}</dd>
        </div>
      </dl>
      {t.entryFeeMinor > 0 ? (
        <p className="text-body-sm text-fg-subtle">
          Prize pool so far:{' '}
          <span className="text-fg">{formatMinor(t.prizePoolMinor, t.currency)}</span> before the
          platform fee
        </p>
      ) : null}
    </Link>
  );
}

// ------------------------------------------------------------------ bracket

const BRACKET_TITLE: Record<BracketNodeView['bracket'], string> = {
  winners: 'Winners bracket',
  losers: 'Losers bracket',
  grand_final: 'Grand final',
  third_place: 'Third place',
  group: 'Rounds',
};

function roundName(bracket: BracketNodeView['bracket'], round: number, total: number): string {
  if (bracket === 'grand_final') return round === 1 ? 'Grand final' : 'Reset';
  if (bracket === 'third_place') return 'Third place';
  if (bracket === 'winners') {
    const fromEnd = total - round;
    if (fromEnd === 0) return 'Final';
    if (fromEnd === 1) return 'Semi-finals';
    if (fromEnd === 2) return 'Quarter-finals';
  }
  return `Round ${round}`;
}

/**
 * Bracket by section and round. Each node shows both players, the winner highlighted,
 * and links to its match(es). Works for every format: elimination shows columns, round
 * robin and Swiss show one column per round.
 */
export function BracketView({
  t,
  names,
  me,
}: {
  t: TournamentDetail;
  names: Map<string, string>;
  me: string | null;
}) {
  if (!t.bracket) return null;
  const nodes = t.bracket.nodes;
  const sections = (['winners', 'losers', 'third_place', 'grand_final', 'group'] as const).filter(
    (b) => nodes.some((n) => n.bracket === b),
  );
  const winnersRounds = Math.max(
    0,
    ...nodes.filter((n) => n.bracket === 'winners').map((n) => n.round),
  );
  return (
    <div className="space-y-8">
      {sections.map((section) => {
        const inSection = nodes.filter((n) => n.bracket === section);
        const rounds = [...new Set(inSection.map((n) => n.round))].sort((a, b) => a - b);
        return (
          <section key={section} className="space-y-3" aria-label={BRACKET_TITLE[section]}>
            {sections.length > 1 ? <h3 className="eyebrow">{BRACKET_TITLE[section]}</h3> : null}
            <div className="flex gap-4 overflow-x-auto pb-2">
              {rounds.map((round) => (
                <div key={round} className="flex w-56 shrink-0 flex-col gap-3">
                  <p className="font-display text-[10px] font-bold uppercase tracking-[0.08em] text-fg-subtle">
                    {roundName(section, round, winnersRounds)}
                  </p>
                  <ol className="flex flex-1 flex-col justify-around gap-3">
                    {inSection
                      .filter((n) => n.round === round)
                      .sort((a, b) => a.position - b.position)
                      .map((n) => (
                        <li key={n.key}>
                          <NodeCard node={n} names={names} me={me} />
                        </li>
                      ))}
                  </ol>
                </div>
              ))}
            </div>
          </section>
        );
      })}
    </div>
  );
}

function NodeCard({
  node,
  names,
  me,
}: {
  node: BracketNodeView;
  names: Map<string, string>;
  me: string | null;
}) {
  const row = (who: string | null, score: number | undefined) => {
    const won =
      node.winner && who === node.winner && (node.status === 'done' || node.status === 'bye');
    const lost = node.status === 'done' && node.winner && who !== node.winner;
    return (
      <div
        className={cn(
          'flex items-center justify-between gap-2 px-3 py-2 text-body-sm',
          won && 'font-semibold text-fg',
          lost && 'text-fg-subtle line-through decoration-fg-disabled',
          !who && 'text-fg-disabled',
          who === me && 'bg-accent/10',
        )}
      >
        <span className="truncate">
          {who
            ? (names.get(who) ?? 'Player')
            : node.status === 'bye' || node.status === 'void'
              ? '—'
              : 'TBD'}
        </span>
        {score !== undefined ? <span className="tabular-nums">{score}</span> : null}
      </div>
    );
  };
  const live = node.status === 'ready';
  const matchId = node.matchIds[node.matchIds.length - 1];
  const body = (
    <div
      className={cn(
        'divide-y divide-line overflow-hidden rounded-control border bg-surface',
        live ? 'border-accent' : 'border-line',
      )}
    >
      {row(node.a, node.score?.a)}
      {row(node.b, node.score?.b)}
      {node.status === 'bye' ? (
        <p className="px-3 py-1 text-[11px] text-fg-subtle">Bye</p>
      ) : node.status === 'void' ? (
        <p className="px-3 py-1 text-[11px] text-fg-subtle">No result (both forfeited)</p>
      ) : node.draw ? (
        <p className="px-3 py-1 text-[11px] text-fg-subtle">Draw</p>
      ) : null}
    </div>
  );
  return matchId && (node.a === me || node.b === me || node.status !== 'waiting') ? (
    <Link
      href={`/matches/${matchId}`}
      aria-label={`Open match ${node.key}`}
      className="block hover:opacity-90"
    >
      {body}
    </Link>
  ) : (
    body
  );
}

// ------------------------------------------------------------------ standings

export function StandingsTable({
  rows,
  names,
  points,
  me,
}: {
  rows: StandingRow[];
  names: Map<string, string>;
  points: boolean;
  me: string | null;
}) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[420px] text-left text-body-sm">
        <caption className="sr-only">Standings</caption>
        <thead>
          <tr className="border-b border-line text-fg-subtle">
            <th scope="col" className="py-2 pr-2 font-medium">
              #
            </th>
            <th scope="col" className="py-2 pr-2 font-medium">
              Player
            </th>
            <th scope="col" className="py-2 pr-2 text-right font-medium">
              W
            </th>
            <th scope="col" className="py-2 pr-2 text-right font-medium">
              D
            </th>
            <th scope="col" className="py-2 pr-2 text-right font-medium">
              L
            </th>
            {points ? (
              <th scope="col" className="py-2 pr-2 text-right font-medium">
                Pts
              </th>
            ) : null}
            <th scope="col" className="py-2 text-right font-medium">
              +/−
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr
              key={r.entryId}
              className={cn('border-b border-line', r.entryId === me && 'bg-accent/10')}
            >
              <td className="py-2 pr-2 tabular-nums">{r.place}</td>
              <td className="py-2 pr-2">
                <Link href={`/profile/${r.entryId}`} className="hover:text-accent hover:underline">
                  {names.get(r.entryId) ?? 'Player'}
                </Link>
              </td>
              <td className="py-2 pr-2 text-right tabular-nums">{r.wins}</td>
              <td className="py-2 pr-2 text-right tabular-nums">{r.draws}</td>
              <td className="py-2 pr-2 text-right tabular-nums">{r.losses}</td>
              {points ? (
                <td className="py-2 pr-2 text-right font-semibold tabular-nums">{r.points ?? 0}</td>
              ) : null}
              <td className="py-2 text-right tabular-nums">
                {r.scoreDiff > 0 ? `+${r.scoreDiff}` : r.scoreDiff}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
