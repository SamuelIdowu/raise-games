'use client';

import { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { notFound, useParams } from 'next/navigation';
import { authApi, roomsApi } from '@raise/api-client';
import { Banner, Button, Icon, SkeletonCard, useToast } from '@/components/ui';
import { MatchChat } from '@/components/match/match-chat';
import { useRoom } from '@/features/community/use-room';

const PAUSE_MINUTES = 24 * 60;

export function RoomClient() {
  const { id } = useParams<{ id: string }>();
  const { toast } = useToast();
  const [meId, setMeId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const chat = useRoom(id, meId);

  useEffect(() => {
    authApi
      .me()
      .then((me) => setMeId(me.id))
      .catch(() => setMeId(null));
  }, []);

  // Names travel with each message: a room has no fixed list of players.
  const players = useMemo(() => {
    const names = new Map<string, string>();
    for (const m of chat.messages)
      if (m.senderId && m.senderName) names.set(m.senderId, m.senderName);
    return [...names].map(([userId, username]) => ({ userId, username }));
  }, [chat.messages]);

  if (chat.missing) notFound();
  if (!chat.room) {
    return chat.error ? (
      <Banner variant="offline">Could not load this room. {chat.error}</Banner>
    ) : (
      <SkeletonCard />
    );
  }
  const room = chat.room;

  const moderate = async (action: () => Promise<unknown>, done: string) => {
    setBusy(true);
    try {
      await action();
      toast({ title: done, variant: 'status' });
    } catch (e) {
      // Staff actions need a recent authenticator code, entered in the admin console.
      toast({
        title: 'Could not do that',
        description: (e as Error).message,
        variant: 'error',
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex max-w-[880px] flex-col gap-3">
      <header className="flex flex-wrap items-center gap-2">
        <Link
          href="/community"
          aria-label="Back to Community"
          className="flex size-11 items-center justify-center rounded-control text-fg-muted hover:bg-overlay"
        >
          <Icon name="chevron-left" size={20} aria-hidden />
        </Link>
        <h1 className="min-w-0 flex-1 truncate font-display text-h2 font-black uppercase text-fg">
          {room.game.name} room
        </h1>
        {room.canModerate ? (
          <Button
            size="sm"
            variant="outline"
            loading={busy}
            onClick={() =>
              void moderate(
                () => roomsApi.setClosed(id, !room.closed),
                room.closed ? 'Room reopened' : 'Room closed',
              ).then(chat.refresh)
            }
          >
            {room.closed ? 'Reopen room' : 'Close room'}
          </Button>
        ) : null}
      </header>

      <p className="text-caption text-fg-muted">
        Everyone who plays {room.game.name} can read this. Never share passwords, bank details or
        payments here.{' '}
        <Link href="/community-rules" className="text-accent hover:underline">
          Community rules
        </Link>
      </p>

      <MatchChat
        matchId={null}
        meId={meId}
        players={players}
        messages={chat.messages}
        locked={!room.canPost}
        lockedText={room.notice ?? undefined}
        canSend
        onSend={chat.send}
        onRetry={chat.retry}
        heading="Room chat"
        emptyText="Nobody has posted yet. Say hello, or ask who is up for a game."
        showNames
        onLoadOlder={chat.loadOlder}
        onReport={(messageId, reason) => roomsApi.report(id, messageId, reason)}
        reportNote="Moderators see this message and the conversation around it."
        blockNote="You will not see their messages here, and neither of you can send the other direct messages. They are not told."
        onBlocked={() => void chat.refresh()}
        staffActions={
          room.canModerate
            ? (entry) => [
                {
                  label: 'Remove message',
                  icon: 'trash',
                  onSelect: () =>
                    void moderate(() => roomsApi.removeMessage(id, entry.id), 'Message removed'),
                },
                {
                  label: 'Pause for 24 hours',
                  icon: 'hourglass',
                  onSelect: () =>
                    void moderate(
                      () => roomsApi.silence(id, entry.senderId!, PAUSE_MINUTES),
                      'Player paused in this room for 24 hours',
                    ),
                },
                {
                  label: 'End pause',
                  icon: 'undo',
                  onSelect: () =>
                    void moderate(() => roomsApi.silence(id, entry.senderId!, 0), 'Pause ended'),
                },
              ]
            : undefined
        }
      />
    </div>
  );
}
