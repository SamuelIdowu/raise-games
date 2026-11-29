'use client';

import { useState } from 'react';
import { organizersApi, type TournamentView } from '@raise/api-client';
import {
  Banner,
  Button,
  ButtonLink,
  EmptyState,
  PageHeader,
  Sheet,
  SkeletonCard,
  Tabs,
  tabPanelProps,
  useToast,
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
import { refresh } from '@/lib/use-api';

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
  const list = useTournaments(view, allGames ? undefined : currentGame);
  const organizer = useOrganizerStatus();
  const [applyOpen, setApplyOpen] = useState(false);
  const canHost = organizer.data?.canHost ?? false;
  const application = organizer.data?.application ?? null;

  const hostAction = canHost ? (
    <ButtonLink href="/tournaments/new">Host a tournament</ButtonLink>
  ) : application?.status === 'pending' ? (
    <Button variant="secondary" disabled>
      Application in review
    </Button>
  ) : (
    <Button variant="secondary" onClick={() => setApplyOpen(true)}>
      Become an organizer
    </Button>
  );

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
        <label className="flex items-center gap-2 text-body-sm text-fg-subtle">
          <input
            type="checkbox"
            checked={allGames}
            onChange={(e) => setAllGames(e.target.checked)}
            className="h-4 w-4 accent-[var(--color-accent)]"
          />
          All games
        </label>
      </div>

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

      <ApplySheet
        open={applyOpen}
        onClose={() => setApplyOpen(false)}
        rejectedNote={application?.status === 'rejected' ? application.reviewNote : null}
      />
    </AppPage>
  );
}

function ApplySheet({
  open,
  onClose,
  rejectedNote,
}: {
  open: boolean;
  onClose: () => void;
  rejectedNote: string | null;
}) {
  const { toast } = useToast();
  const [pitch, setPitch] = useState('');
  const [busy, setBusy] = useState(false);
  const tooShort = pitch.trim().length < 20;
  const submit = async () => {
    setBusy(true);
    try {
      await organizersApi.apply(pitch.trim());
      toast({
        title: 'Application sent',
        description: 'We will let you know when it is reviewed.',
      });
      refresh('tournaments:organizer');
      onClose();
    } catch (e) {
      toast({
        title: 'Could not send your application',
        description: e instanceof Error ? e.message : undefined,
        variant: 'error',
      });
    } finally {
      setBusy(false);
    }
  };
  return (
    <Sheet
      open={open}
      onClose={onClose}
      title="Become an organizer"
      footer={
        <Button fullWidth loading={busy} disabled={tooShort} onClick={() => void submit()}>
          Send application
        </Button>
      }
    >
      <div className="space-y-4 text-body-sm">
        <p className="text-fg-subtle">
          Organizers run their own tournaments on RAISE. Every event is still reviewed before it
          opens, and disputes are always decided by RAISE moderators.
        </p>
        {rejectedNote ? (
          <Banner variant="system">Your last application was not approved: {rejectedNote}</Banner>
        ) : null}
        <label className="flex flex-col gap-2">
          <span className="font-medium text-fg">Tell us about the events you want to run</span>
          <textarea
            value={pitch}
            onChange={(e) => setPitch(e.target.value)}
            rows={6}
            maxLength={1000}
            className="rounded-control border border-line-strong bg-surface p-3 text-body text-fg focus:border-accent focus:outline-none"
            placeholder="Which games, how often, who plays, and any events you have run before."
          />
          <span className="text-fg-subtle">
            {pitch.trim().length}/1000 · at least 20 characters
          </span>
        </label>
      </div>
    </Sheet>
  );
}
