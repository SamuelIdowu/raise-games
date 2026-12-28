'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ApiError,
  ClientEvents,
  ServerEvents,
  roomsApi,
  type Room,
  type RoomMessage,
} from '@raise/api-client';
import { getSocket } from '@/lib/realtime';
import { useApi } from '@/lib/use-api';
import { POLL_INTERVAL_MS, mergeMessages, type ChatEntry } from '@/lib/use-match-room';

/** The player's rooms; `data` is null while the feature is off, so callers show nothing. */
export function useRooms() {
  return useApi('rooms:list', () => roomsApi.list(), { maxAgeMs: 60_000 });
}

export type RoomEntry = ChatEntry & Partial<Pick<RoomMessage, 'senderName' | 'removed'>>;

/**
 * One community room. Live over the shared socket (`room:subscribe`), polling while it is
 * down. Sends go over HTTP with a client message id, so a retry never posts twice.
 * `missing` is true on a 404: the feature is off or this room is not for this player.
 */
export function useRoom(id: string, meId: string | null) {
  const [room, setRoom] = useState<Room | null>(null);
  const [messages, setMessages] = useState<RoomEntry[]>([]);
  const [older, setOlder] = useState<string | null>(null);
  const [missing, setMissing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const hidden = useRef<Set<string>>(new Set());
  const loadedOnce = useRef(false);

  const refreshRoom = useCallback(async () => {
    try {
      const next = await roomsApi.get(id);
      hidden.current = new Set(next.hiddenUserIds);
      setRoom(next);
      // A new block hides that player's messages already on screen.
      setMessages((prev) => prev.filter((m) => !m.senderId || !hidden.current.has(m.senderId)));
      setError(null);
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) setMissing(true);
      else setError((e as Error).message);
    }
  }, [id]);

  const refreshMessages = useCallback(async () => {
    try {
      const page = await roomsApi.messages(id);
      setMessages((prev) => mergeMessages(prev, page.messages));
      // Only the first load sets the cursor: a refresh must not undo "earlier messages".
      if (!loadedOnce.current) setOlder(page.nextCursor);
      loadedOnce.current = true;
      void roomsApi.markRead(id).catch(() => undefined);
    } catch {
      // Keep what we have; the next poll or live event retries.
    }
  }, [id]);

  const loadOlder = useCallback(async () => {
    if (!older) return;
    try {
      const page = await roomsApi.messages(id, older);
      setMessages((prev) => mergeMessages(prev, page.messages));
      setOlder(page.nextCursor);
    } catch (e) {
      setError((e as Error).message);
    }
  }, [id, older]);

  useEffect(() => {
    // Both set state only after their fetch resolves; the rule cannot see past the await.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void refreshRoom();
    void refreshMessages();
  }, [refreshRoom, refreshMessages]);

  useEffect(() => {
    const socket = getSocket();
    let timer: ReturnType<typeof setInterval> | null = null;
    const poll = () => {
      timer ??= setInterval(() => void refreshMessages(), POLL_INTERVAL_MS);
    };
    const stop = () => {
      if (timer) clearInterval(timer);
      timer = null;
    };
    if (!socket) {
      poll();
      return stop;
    }
    const subscribe = () => {
      socket.emit(
        ClientEvents.RoomSubscribe,
        { conversationId: id },
        (ack: { ok: boolean } | undefined) => {
          if (ack?.ok) stop();
          else poll();
          // After joining, so nothing sent in between is missed.
          void refreshMessages();
        },
      );
    };
    const onMessage = (msg: RoomMessage) => {
      if (msg.conversationId !== id) return;
      if (msg.senderId && hidden.current.has(msg.senderId)) return;
      setMessages((prev) => mergeMessages(prev, [msg]));
    };
    const onRemoved = (e: { conversationId: string; messageId: string; body: string }) => {
      if (e.conversationId !== id) return;
      setMessages((prev) =>
        prev.map((m) => (m.id === e.messageId ? { ...m, body: e.body, removed: true } : m)),
      );
    };
    const onChanged = (e: { conversationId: string }) => {
      if (e.conversationId === id) void refreshRoom();
    };
    socket.on(ServerEvents.RoomMessage, onMessage);
    socket.on(ServerEvents.RoomMessageRemoved, onRemoved);
    socket.on(ServerEvents.RoomChanged, onChanged);
    socket.on('connect', subscribe);
    socket.on('disconnect', poll);
    socket.on('connect_error', poll);
    if (socket.connected) subscribe();
    else if (!socket.active) poll();
    return () => {
      stop();
      socket.emit(ClientEvents.RoomUnsubscribe, { conversationId: id });
      socket.off(ServerEvents.RoomMessage, onMessage);
      socket.off(ServerEvents.RoomMessageRemoved, onRemoved);
      socket.off(ServerEvents.RoomChanged, onChanged);
      socket.off('connect', subscribe);
      socket.off('disconnect', poll);
      socket.off('connect_error', poll);
    };
  }, [id, refreshMessages, refreshRoom]);

  const deliver = useCallback(
    async (body: string, clientMsgId: string) => {
      try {
        const result = await roomsApi.send(id, body, clientMsgId);
        setMessages((prev) => mergeMessages(prev, [result.message]));
      } catch (e) {
        const message = e instanceof TypeError ? 'Not sent' : (e as Error).message;
        setMessages((prev) =>
          prev.map((m) =>
            m.clientMsgId === clientMsgId && m.delivery !== 'sent'
              ? { ...m, delivery: 'failed', error: message }
              : m,
          ),
        );
        // Closed or paused since the page loaded: refresh so the composer gives way.
        if (e instanceof ApiError && e.status === 403) void refreshRoom();
      }
    },
    [id, refreshRoom],
  );

  const send = useCallback(
    (body: string) => {
      const clientMsgId = crypto.randomUUID();
      setMessages((prev) => [
        ...prev,
        {
          id: `local-${clientMsgId}`,
          matchId: null,
          conversationId: id,
          senderId: meId,
          kind: 'user',
          body,
          clientMsgId,
          createdAt: new Date().toISOString(),
          delivery: 'sending',
        },
      ]);
      void deliver(body, clientMsgId);
    },
    [deliver, id, meId],
  );

  const retry = useCallback(
    (clientMsgId: string) => {
      const entry = messages.find((m) => m.clientMsgId === clientMsgId && m.delivery === 'failed');
      if (!entry) return;
      setMessages((prev) =>
        prev.map((m) =>
          m.clientMsgId === clientMsgId ? { ...m, delivery: 'sending', error: undefined } : m,
        ),
      );
      void deliver(entry.body, clientMsgId);
    },
    [deliver, messages],
  );

  return {
    room,
    messages,
    missing,
    error,
    send,
    retry,
    refresh: refreshRoom,
    loadOlder: older ? loadOlder : undefined,
  };
}
