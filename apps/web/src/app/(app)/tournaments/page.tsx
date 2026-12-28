'use client';

import { useState } from 'react';
import type { TournamentView } from '@raise/api-client';
import {
  Banner,
  Button,
  ButtonLink,
  EmptyState,
  PageHeader,
  SkeletonCard,
  Tabs,
  tabPanelProps,
} from '@/components/ui';
import { AppPage, RailCard } from '@/components/app/AppPage';
import { NextMatchRail } from '@/components/app/widgets';
import { useGame } from '@/components/shell/GameProvider';
import {
  FORMAT_HELP,
  FORMAT_LABEL,
  TournamentCard,
  useOrganizerStatus,
  useTournaments,
} from '@/features/tournaments/tournament-kit';

const TABS: ReadonlyArray<{ key: TournamentView; label: string }> = [
  { key: 'upcoming', label: 'Open' },
  { key: 'live', label: 'Live' },
  { key: 'mine', label: 'My events' },
  { key: 'past', label: 'Finished' },
  { key: 'hosting', label: 'Hosting' },
];

const EMPTY: Record<TournamentView, { title: string; description: string }> = {
  upcoming: {
    title: 'No tournaments open right now',
    description:
      'New events appear here when registration opens. Challenge a player while you wait.',
  },
  live: { title: 'Nothing live', description: 'Tournaments show here once their bracket starts.' },
  mine: {
    title: 'You have not joined a tournament',
    description: 'Pick one from Open and register.',
  },
  past: {
    title: 'No finished tournaments yet',
    description: 'Final standings stay here after each event.',
  },
  hosting: {
    title: 'You are not hosting anything',
    description: 'Create an event and it will show here.',
  },
};

/** Stage 3: browse tournaments, join one, or host your own. */
export default function TournamentsPage() {
  const { currentGame } = useGame();
  const [view, setView] = useState<TournamentView>('upcoming');
  const [allGames, setAllGames] = useState(false);
  // Your own events show whatever game is selected: hiding one looks like it was lost.
  const own = view === 'mine' || view === 'hosting';
  const list = useTournaments(view, own || allGames ? undefined : currentGame);
  const organizer = useOrganizerStatus();
  // Any player can host while player hosting is switched on; no application needed.
  const canHost = organizer.data?.canHost ?? false;
  const hosting = useTournaments('hosting');
  const inReview = hosting.data?.items.filter((t) => t.status === 'pending_review') ?? [];

  const hostAction = canHost ? (
    <ButtonLink href="/tournaments/new">Host a tournament</ButtonLink>
  ) : null;

  return (
    <AppPage
      className="pb-24"
      header={
        <PageHeader
          eyebrow="Compete"
          title="Tournaments"
          subtitle="Brackets, leagues and Swiss events. Matches are played like any challenge: agree a time, play, report the result."
          action={hostAction}
        />
      }
      rail={
        <>
          <NextMatchRail />
          <RailCard title="Formats">
            <ul className="space-y-3 text-body-sm">
              {(Object.keys(FORMAT_LABEL) as Array<keyof typeof FORMAT_LABEL>).map((f) => (
                <li key={f}>
                  <p className="font-medium text-fg">{FORMAT_LABEL[f]}</p>
                  <p className="text-fg-subtle">{FORMAT_HELP[f]}</p>
                </li>
              ))}
            </ul>
          </RailCard>
        </>
      }
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Tabs
          items={TABS}
          value={view}
          onChange={setView}
          idPrefix="tournaments"
          aria-label="Tournament lists"
        />
        {own ? null : (
          <label className="flex items-center gap-2 text-body-sm text-fg-subtle">
            <input
              type="checkbox"
              checked={allGames}
              onChange={(e) => setAllGames(e.target.checked)}
              className="h-4 w-4 accent-[var(--color-accent)]"
            />
            All games
          </label>
        )}
      </div>

      {view === 'upcoming' && inReview.length > 0 ? (
        <Banner
          variant="system"
          action={
            <Button variant="ghost" onClick={() => setView('hosting')}>
              See your events
            </Button>
          }
        >
          {inReview.length === 1
            ? `“${inReview[0]!.title}” is waiting for staff review.`
            : `${inReview.length} of your events are waiting for staff review.`}{' '}
          It will show here for everyone once approved.
        </Banner>
      ) : null}

      <div {...tabPanelProps('tournaments', view)} className="space-y-4">
        {list.error && !list.data ? (
          <Banner
            variant="system"
            action={
              <Button variant="ghost" onClick={list.reload}>
                Try again
              </Button>
            }
          >
            {list.error}
          </Banner>
        ) : null}
        {!list.data && !list.error ? (
          <div className="grid gap-4 md:grid-cols-2" aria-busy="true">
            <SkeletonCard />
            <SkeletonCard />
          </div>
        ) : null}
        {list.data && list.data.items.length === 0 ? (
          <EmptyState
            pixel="crown"
            eyebrow="Tournaments"
            title={EMPTY[view].title}
            description={EMPTY[view].description}
            action={
              view === 'hosting' && canHost ? (
                <ButtonLink href="/tournaments/new">Host a tournament</ButtonLink>
              ) : (
                <ButtonLink href="/play" variant="secondary">
                  Find a challenge
                </ButtonLink>
              )
            }
          />
        ) : null}
        {list.data && list.data.items.length > 0 ? (
          <div className="grid gap-4 md:grid-cols-2">
            {list.data.items.map((t) => (
              <TournamentCard key={t.id} t={t} />
            ))}
          </div>
        ) : null}
      </div>
    </AppPage>
  );
}
