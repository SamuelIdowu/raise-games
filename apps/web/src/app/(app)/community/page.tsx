'use client';

import Link from 'next/link';
import { notFound } from 'next/navigation';
import { Banner, Button, ButtonLink, EmptyState, PageHeader, SkeletonCard } from '@/components/ui';
import { AppPage } from '@/components/app/AppPage';
import { MyChallengesRail, NextMatchRail } from '@/components/app/widgets';
import { useRooms } from '@/features/community/use-room';
import { formatRelative } from '@/lib/datetime';

/** Community: one public chat room for each game the player has on their profile. */
export default function CommunityPage() {
  const rooms = useRooms();
  // Feature off: the page does not exist.
  if (rooms.data === null) notFound();

  return (
    <AppPage
      header={
        <PageHeader
          eyebrow="Meet players"
          title="Community"
          subtitle="One chat room per game. Find opponents, share tips and talk about matches."
        />
      }
      rail={
        <>
          <NextMatchRail />
          <MyChallengesRail />
        </>
      }
    >
      {rooms.error && !rooms.data ? (
        <Banner
          variant="offline"
          action={
            <Button variant="ghost" onClick={rooms.reload}>
              Try again
            </Button>
          }
        >
          Could not load rooms. {rooms.error}
        </Banner>
      ) : !rooms.data ? (
        <SkeletonCard />
      ) : rooms.data.items.length === 0 ? (
        <EmptyState
          pixel="chat"
          tone="brand"
          eyebrow="No rooms yet"
          title="Add a game to join its room"
          description="Every game has its own room. Add the games you play to your profile and their rooms show here."
          action={<ButtonLink href="/profile">Open your profile</ButtonLink>}
        />
      ) : (
        <ul className="divide-y divide-line surface-card rounded-card">
          {rooms.data.items.map((r) => (
            <li key={r.conversationId}>
              <Link
                href={`/community/${r.conversationId}`}
                className="flex min-h-14 items-center gap-3 px-4 py-3 hover:bg-overlay"
              >
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-body-sm font-semibold text-fg">
                    {r.game.name}
                  </span>
                  <span className="block text-body-sm text-fg-muted">
                    {r.members} {r.members === 1 ? 'player' : 'players'}
                    {r.closed ? ' · Closed for now' : ''}
                  </span>
                </span>
                {r.lastAt ? (
                  <time className="text-caption text-fg-subtle" dateTime={r.lastAt}>
                    {formatRelative(r.lastAt)}
                  </time>
                ) : null}
                {r.unread ? (
                  <span className="size-2 rounded-full bg-accent">
                    <span className="sr-only">Unread</span>
                  </span>
                ) : null}
              </Link>
            </li>
          ))}
        </ul>
      )}
      <p className="text-caption text-fg-muted">
        Rooms are public to players of that game and moderated.{' '}
        <Link href="/community-rules" className="text-accent hover:underline">
          Community rules
        </Link>
      </p>
    </AppPage>
  );
}
