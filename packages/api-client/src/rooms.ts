import { ApiError, apiFetch } from './fetch';
import type { ChatMessage, ReportReason } from './chat';

/** Community rooms, one per game. Every endpoint 404s while `community.rooms` is off. */

export interface RoomItem {
  conversationId: string;
  game: { key: string; name: string };
  closed: boolean;
  members: number;
  lastAt: string | null;
  unread: boolean;
}

export interface Room {
  conversationId: string;
  game: { key: string; name: string };
  closed: boolean;
  canPost: boolean;
  /** Why the player cannot post, shown instead of the composer. */
  notice: string | null;
  /** Players the caller blocked: their live messages are not shown. */
  hiddenUserIds: string[];
  canModerate: boolean;
}

export interface RoomMessage extends ChatMessage {
  senderName: string;
  /** Hidden by a moderator; `body` is a placeholder. */
  removed: boolean;
}

const post = <T>(path: string, body?: unknown) =>
  apiFetch<T>(path, { method: 'POST', ...(body ? { body: JSON.stringify(body) } : {}) });

export const roomsApi = {
  /** Resolves `null` while the feature is off (404), so callers can hide every entry point. */
  list: async (): Promise<{ items: RoomItem[] } | null> => {
    try {
      return await apiFetch<{ items: RoomItem[] }>('/rooms');
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) return null;
      throw e;
    }
  },
  get: (id: string) => apiFetch<Room>(`/rooms/${id}`),
  messages: (id: string, before?: string) =>
    apiFetch<{ messages: RoomMessage[]; nextCursor: string | null }>(
      `/rooms/${id}/messages${before ? `?before=${encodeURIComponent(before)}` : ''}`,
    ),
  send: (id: string, body: string, clientMsgId: string) =>
    post<{ message: RoomMessage; deduped: boolean }>(`/rooms/${id}/messages`, {
      body,
      clientMsgId,
    }),
  markRead: (id: string) => post<void>(`/rooms/${id}/read`),
  report: (id: string, messageId: string, reason: ReportReason) =>
    post<{ reportId: string | null; alreadyReported: boolean }>(
      `/rooms/${id}/messages/${messageId}/report`,
      { reason },
    ),

  // Staff (role + MFA).
  removeMessage: (id: string, messageId: string) =>
    post<{ removed: true }>(`/admin/rooms/${id}/messages/${messageId}/remove`),
  silence: (id: string, userId: string, minutes: number) =>
    post<{ silencedUntil: string | null }>(`/admin/rooms/${id}/silence`, { userId, minutes }),
  setClosed: (id: string, closed: boolean) =>
    post<{ closed: boolean }>(`/admin/rooms/${id}/closed`, { closed }),
};
