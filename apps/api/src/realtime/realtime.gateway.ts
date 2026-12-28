import { env } from '../config/env.instance';
import { HttpException, Logger, OnModuleDestroy } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import {
  ConnectedSocket,
  MessageBody,
  OnGatewayDisconnect,
  OnGatewayInit,
  SubscribeMessage,
  WebSocketGateway,
} from '@nestjs/websockets';
import type { Server, Socket } from 'socket.io';
import { z } from 'zod';
import { v7 as uuidv7 } from 'uuid';
import { db, schema } from '../db/client';
import { enforceRateLimit } from '../shared/rate-limit';
import { clientIpFrom } from '../shared/client-ip';
import {
  AccessDeniedError,
  checkSessionActive,
  verifyAccessToken,
  type AuthedUser,
} from '../auth/jwt-auth.guard';
import { ChatService } from '../chat/chat.service';
import { sendMessageSchema } from '../chat/chat.schemas';
import { MatchesService } from '../matches/matches.service';
import { RealtimePublisher } from './realtime.publisher';
import {
  BOARD_ROOM,
  ClientEvents,
  communityRoom,
  matchRoom,
  userRoom,
  type Ack,
} from './realtime.events';
import { RoomsService } from '../community/rooms.service';
import {
  PRESENCE_REFRESH_MS,
  markOffline,
  markOnline,
  touchLastSeen,
  touchLastSeenMany,
} from '../presence/presence';

interface SocketData {
  user: AuthedUser;
}
type AppSocket = Socket & { data: SocketData };

const subscribeSchema = z.object({ matchId: z.uuid() });
const roomSchema = z.object({ conversationId: z.uuid() });
const chatSendSchema = sendMessageSchema.extend({ matchId: z.uuid() });

/** Max match rooms one socket may hold (a player has few live matches at once). */
const MAX_MATCH_ROOMS = 20;
/** One screen shows one community room; a few allows for quick switching. */
const MAX_COMMUNITY_ROOMS = 5;

function fail(error: unknown): { ok: false; error: string; status: number } {
  if (error instanceof HttpException) {
    const response = error.getResponse();
    const message =
      typeof response === 'string'
        ? response
        : ((response as { message?: string | string[] }).message ?? error.message);
    return {
      ok: false,
      error: Array.isArray(message) ? message.join('; ') : message,
      status: error.getStatus(),
    };
  }
  if (error instanceof z.ZodError) return { ok: false, error: 'Invalid payload', status: 400 };
  return { ok: false, error: 'Something went wrong', status: 500 };
}

/**
 * The single real-time connection (F7.1): chat, live match state, notifications.
 *
 * Auth: the access JWT is sent in the handshake (`auth.token`) and checked with the
 * same rules as the HTTP guard before the connection is accepted. Because a socket can
 * outlive a logout or a sanction, connected sockets are re-checked every minute and
 * disconnected when their session is no longer active.
 *
 * Authorization: rooms are joined only server-side. `match:{id}` requires being a
 * participant (or moderator/admin, read-only) — a client cannot name a room to join.
 */
@WebSocketGateway({ transports: ['websocket'] })
export class RealtimeGateway implements OnGatewayInit, OnGatewayDisconnect, OnModuleDestroy {
  private readonly logger = new Logger(RealtimeGateway.name);
  private server!: Server;
  private revalidateTimer: NodeJS.Timeout | null = null;
  private presenceTimer: NodeJS.Timeout | null = null;

  static readonly REVALIDATE_MS = 60_000;

  constructor(
    private readonly jwt: JwtService,
    private readonly publisher: RealtimePublisher,
    private readonly matches: MatchesService,
    private readonly chat: ChatService,
    private readonly rooms: RoomsService,
  ) {}

  afterInit(server: Server): void {
    this.server = server;
    this.publisher.attach(server);

    server.use((socket, next) => {
      const token = (socket.handshake.auth as { token?: unknown } | undefined)?.token;
      if (typeof token !== 'string' || token.length === 0) {
        return next(new Error('unauthenticated'));
      }
      // Each accepted handshake costs ~3 DB reads; cap attempts per IP before doing them.
      enforceRateLimit(`rl:ws:connect:${handshakeIp(socket)}`, env.WS_CONNECT_LIMIT_PER_MIN, 60_000)
        .then(() => verifyAccessToken(this.jwt, token))
        .then((user) => {
          (socket as AppSocket).data.user = user;
          void socket.join(userRoom(user.sub));
          void socket.join(BOARD_ROOM);
          // Presence is best effort: it never blocks or fails a connection.
          void markOnline([user.sub]).catch(() => undefined);
          void touchLastSeen(user.sub).catch(() => undefined);
          next();
        })
        .catch((error: unknown) => {
          if (error instanceof HttpException && error.getStatus() === 429) {
            return next(new Error('rate_limited'));
          }
          next(new Error(error instanceof AccessDeniedError ? error.reason : 'unauthenticated'));
        });
    });

    this.revalidateTimer = setInterval(() => {
      void this.revalidateSessions().catch((error: Error) =>
        this.logger.warn(`session revalidation failed: ${error.message}`),
      );
    }, RealtimeGateway.REVALIDATE_MS);
    this.revalidateTimer.unref?.();

    this.presenceTimer = setInterval(() => {
      void this.refreshPresence().catch((error: Error) =>
        this.logger.warn(`presence refresh failed: ${error.message}`),
      );
    }, PRESENCE_REFRESH_MS);
    this.presenceTimer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.revalidateTimer) clearInterval(this.revalidateTimer);
    if (this.presenceTimer) clearInterval(this.presenceTimer);
  }

  /** Re-marks this instance's connected players online before their presence key expires. */
  async refreshPresence(): Promise<void> {
    if (!this.server) return;
    const sockets = (await this.server.local.fetchSockets()) as unknown as AppSocket[];
    const ids = sockets.map((s) => s.data.user?.sub).filter((id): id is string => !!id);
    await markOnline(ids);
    await touchLastSeenMany(ids);
  }

  /** The player's last socket (on any instance) closed: offline, and last seen now. */
  async handleDisconnect(socket: AppSocket): Promise<void> {
    const userId = socket.data?.user?.sub;
    if (!userId || !this.server) return;
    try {
      const room = this.server.in(userRoom(userId));
      if ((await room.fetchSockets()).length > 0) return;
      await markOffline(userId);
      // A reload can connect a new socket while the old one is being cleared: put it back.
      if ((await room.fetchSockets()).length > 0) await markOnline([userId]);
    } catch (error) {
      this.logger.warn(`presence on disconnect failed: ${(error as Error).message}`);
    }
  }

  /**
   * Disconnects this instance's sockets whose session was revoked, expired, or whose
   * account was suspended or deleted since they connected. Public for tests.
   */
  async revalidateSessions(): Promise<number> {
    if (!this.server) return 0;
    const sockets = (await this.server.local.fetchSockets()) as unknown as AppSocket[];
    const bySession = new Map<string, AppSocket[]>();
    for (const socket of sockets) {
      const user = socket.data.user;
      if (!user) continue;
      const key = `${user.sub}:${user.sid}`;
      bySession.set(key, [...(bySession.get(key) ?? []), socket]);
    }

    let dropped = 0;
    for (const [key, group] of bySession) {
      const [userId, sessionId] = key.split(':') as [string, string];
      try {
        const role = await checkSessionActive(userId, sessionId);
        for (const socket of group) socket.data.user.role = role; // pick up role changes
      } catch (error) {
        if (!(error instanceof AccessDeniedError)) throw error;
        for (const socket of group) {
          socket.emit('auth:revoked', { reason: error.reason });
          socket.disconnect(true);
          dropped += 1;
        }
      }
    }
    return dropped;
  }

  @SubscribeMessage(ClientEvents.MatchSubscribe)
  async subscribe(
    @ConnectedSocket() socket: AppSocket,
    @MessageBody() body: unknown,
  ): Promise<Ack<{ matchId: string; version: number; status: string }>> {
    try {
      const { matchId } = subscribeSchema.parse(body);
      await enforceRateLimit(`rl:ws:subscribe:${socket.data.user.sub}`, 60, 60_000);
      const { match, isParticipant } = await this.matches.access(matchId, socket.data.user);
      const joined = [...socket.rooms].filter((r) => r.startsWith('match:')).length;
      if (!socket.rooms.has(matchRoom(matchId)) && joined >= MAX_MATCH_ROOMS) {
        return { ok: false, error: 'Too many match subscriptions', status: 429 };
      }
      const alreadyJoined = socket.rooms.has(matchRoom(matchId));
      await socket.join(matchRoom(matchId));
      // Staff in a match room receive the live chat: audit it like the HTTP evidence read
      // (TA: every admin action is audited). Once per socket per match.
      if (!isParticipant && !alreadyJoined) {
        await db.insert(schema.auditLog).values({
          id: uuidv7(),
          actorId: socket.data.user.sub,
          action: 'chat.live_read_as_staff',
          objectType: 'match',
          objectId: matchId,
          after: { socketId: socket.id, role: socket.data.user.role },
          ip: handshakeIp(socket),
        });
      }
      // Current state in the ack, so a (re)subscribing client never misses a transition
      // that happened while it was disconnected.
      return { ok: true, data: { matchId, version: match.version, status: match.status } };
    } catch (error) {
      return fail(error);
    }
  }

  @SubscribeMessage(ClientEvents.MatchUnsubscribe)
  async unsubscribe(
    @ConnectedSocket() socket: AppSocket,
    @MessageBody() body: unknown,
  ): Promise<Ack<{ matchId: string }>> {
    try {
      const { matchId } = subscribeSchema.parse(body);
      await socket.leave(matchRoom(matchId));
      return { ok: true, data: { matchId } };
    } catch (error) {
      return fail(error);
    }
  }

  @SubscribeMessage(ClientEvents.RoomSubscribe)
  async roomSubscribe(
    @ConnectedSocket() socket: AppSocket,
    @MessageBody() body: unknown,
  ): Promise<Ack<{ conversationId: string }>> {
    try {
      const { conversationId } = roomSchema.parse(body);
      await enforceRateLimit(`rl:ws:subscribe:${socket.data.user.sub}`, 60, 60_000);
      await this.rooms.assertCanWatch(socket.data.user, conversationId);
      const room = communityRoom(conversationId);
      const joined = [...socket.rooms].filter((r) => r.startsWith(communityRoom(''))).length;
      if (!socket.rooms.has(room) && joined >= MAX_COMMUNITY_ROOMS) {
        return { ok: false, error: 'Too many room subscriptions', status: 429 };
      }
      await socket.join(room);
      return { ok: true, data: { conversationId } };
    } catch (error) {
      return fail(error);
    }
  }

  @SubscribeMessage(ClientEvents.RoomUnsubscribe)
  async roomUnsubscribe(
    @ConnectedSocket() socket: AppSocket,
    @MessageBody() body: unknown,
  ): Promise<Ack<{ conversationId: string }>> {
    try {
      const { conversationId } = roomSchema.parse(body);
      await socket.leave(communityRoom(conversationId));
      return { ok: true, data: { conversationId } };
    } catch (error) {
      return fail(error);
    }
  }

  @SubscribeMessage(ClientEvents.ChatSend)
  async chatSend(@ConnectedSocket() socket: AppSocket, @MessageBody() body: unknown) {
    try {
      const { matchId, body: text, clientMsgId } = chatSendSchema.parse(body);
      const result = await this.chat.send(socket.data.user, matchId, { body: text, clientMsgId });
      return { ok: true as const, data: result };
    } catch (error) {
      return fail(error);
    }
  }
}

/** The player's IP for a socket, through the same TRUST_PROXY hops as HTTP (audit B2). */
function handshakeIp(socket: Socket): string {
  return clientIpFrom(
    socket.handshake.address,
    socket.handshake.headers['x-forwarded-for'],
    env.TRUST_PROXY,
  );
}
