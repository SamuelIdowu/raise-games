import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { and, desc, eq, gt, isNull, lt, notInArray, or, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import type { AuthedUser } from '../auth/jwt-auth.guard';
import { allowChatSend, allowWindows } from '../chat/chat.rate-limit';
import { validateBody } from '../chat/chat.rules';
import type { ReportReason } from '../chat/chat.service';
import { FILTER_VERSION, runKeywordFilter } from '../chat/keyword-filter';
import { reportConversationMessage } from '../chat/message-report';
import { db, schema } from '../db/client';
import type { Tx } from '../db/tx';
import { getStanding } from '../moderation/standing';
import { ServerEvents, communityRoom } from '../realtime/realtime.events';
import { RealtimePublisher } from '../realtime/realtime.publisher';
import { cursorSchemas, decodeCursor, encodeCursor } from '../shared/cursor';
import { stageFlagEnabled } from '../shared/stage-flag';
import { ROOM_COPY, ROOM_LIMITS, ROOMS_FLAG_KEY, postingNotice } from './rooms.rules';

type MessageRow = typeof schema.messages.$inferSelect;

export interface RoomMessageDto {
  id: string;
  /** Always null: a room belongs to no match. Kept so the chat components can render it. */
  matchId: null;
  conversationId: string;
  senderId: string | null;
  senderName: string;
  kind: 'user' | 'system';
  body: string;
  removed: boolean;
  clientMsgId: string | null;
  createdAt: string;
}

function toDto(row: MessageRow, senderName: string | null): RoomMessageDto {
  const removed = row.removedAt !== null;
  return {
    id: row.id,
    matchId: null,
    conversationId: row.conversationId,
    senderId: row.senderId,
    senderName: senderName ?? 'Player',
    kind: row.kind,
    // The original text stays in the database as evidence and never reaches players again.
    body: removed ? ROOM_COPY.removed : row.body,
    removed,
    clientMsgId: row.clientMsgId,
    createdAt: row.createdAt.toISOString(),
  };
}

const isStaff = (u: Pick<AuthedUser, 'role'>) => u.role === 'moderator' || u.role === 'admin';

/**
 * Community rooms: one per game. Members are the players who have that game on their
 * profile, so there is nothing to join or leave; staff can enter every room to moderate.
 * Messages reuse the match-chat table, 500-character rule, keyword filter and report queue.
 * Sending creates no notifications: a busy room would flood every member.
 */
@Injectable()
export class RoomsService {
  constructor(private readonly publisher: RealtimePublisher) {}

  // ------------------------------------------------------------ access

  /** The room and whether this player may be in it. 404 for everyone else. */
  private async room(me: AuthedUser, conversationId: string) {
    const c = schema.conversations;
    const cp = schema.conversationParticipants;
    const [row] = await db
      .select({
        gameId: schema.games.id,
        gameKey: schema.games.key,
        gameName: schema.games.name,
        lockedAt: c.lockedAt,
        silencedUntil: cp.silencedUntil,
        member: sql<boolean>`exists (select 1 from game_profiles gp where gp.game_id = ${c.gameId} and gp.user_id = ${me.sub})`,
      })
      .from(c)
      .innerJoin(schema.games, eq(schema.games.id, c.gameId))
      .leftJoin(cp, and(eq(cp.conversationId, c.id), eq(cp.userId, me.sub)))
      .where(and(eq(c.id, conversationId), eq(c.scope, 'room')))
      .limit(1);
    if (!row || (!row.member && !isStaff(me))) throw new NotFoundException(ROOM_COPY.notFound);
    return row;
  }

  /** For the socket gateway, which has no route guard: checks the flag as well. */
  async assertCanWatch(me: AuthedUser, conversationId: string): Promise<void> {
    if (!(await stageFlagEnabled(ROOMS_FLAG_KEY))) throw new NotFoundException();
    await this.room(me, conversationId);
  }

  private async blockedBy(me: string): Promise<string[]> {
    const rows = await db
      .select({ id: schema.userBlocks.blockedId })
      .from(schema.userBlocks)
      .where(eq(schema.userBlocks.blockerId, me));
    return rows.map((r) => r.id);
  }

  // ------------------------------------------------------------ reads

  /** Rooms for the player's games (every game for staff). Creates a missing room. */
  async list(me: AuthedUser) {
    const g = schema.games;
    const visible = await db
      .select({ id: g.id })
      .from(g)
      .where(
        and(
          eq(g.status, 'enabled'),
          isStaff(me)
            ? undefined
            : sql`exists (select 1 from game_profiles gp where gp.game_id = ${g.id} and gp.user_id = ${me.sub})`,
        ),
      );
    if (visible.length === 0) return { items: [] };
    await db
      .insert(schema.conversations)
      .values(visible.map((v) => ({ id: uuidv7(), scope: 'room' as const, gameId: v.id })))
      .onConflictDoNothing({ target: schema.conversations.gameId });

    const { rows } = await db.execute<{
      conversation_id: string;
      game_key: string;
      game_name: string;
      closed: boolean;
      members: number;
      last_at: string | null;
      unread: boolean;
    }>(sql`
      SELECT c.id AS conversation_id, g.key AS game_key, g.name AS game_name,
             c.locked_at IS NOT NULL AS closed,
             (SELECT count(*)::int FROM game_profiles gp WHERE gp.game_id = g.id) AS members,
             lm.created_at AS last_at,
             (lm.created_at IS NOT NULL AND lm.sender_id IS DISTINCT FROM ${me.sub}
               AND (cp.last_read_at IS NULL OR lm.created_at > cp.last_read_at)) AS unread
      FROM conversations c
      JOIN games g ON g.id = c.game_id
      LEFT JOIN conversation_participants cp ON cp.conversation_id = c.id AND cp.user_id = ${me.sub}
      LEFT JOIN LATERAL (
        SELECT m.created_at, m.sender_id FROM messages m
        WHERE m.conversation_id = c.id AND m.removed_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM user_blocks b
                          WHERE b.blocker_id = ${me.sub} AND b.blocked_id = m.sender_id)
        ORDER BY m.created_at DESC, m.id DESC LIMIT 1
      ) lm ON true
      WHERE c.scope = 'room' AND c.game_id IN (${sql.join(
        visible.map((v) => sql`${v.id}`),
        sql`, `,
      )})
      ORDER BY g.name`);
    return {
      items: rows.map((r) => ({
        conversationId: r.conversation_id,
        game: { key: r.game_key, name: r.game_name },
        closed: r.closed,
        members: Number(r.members),
        lastAt: r.last_at ? new Date(r.last_at).toISOString() : null,
        unread: r.unread,
      })),
    };
  }

  /** Header for the room screen. */
  async get(me: AuthedUser, conversationId: string) {
    const room = await this.room(me, conversationId);
    const [standing, hiddenUserIds] = await Promise.all([
      getStanding(me.sub),
      this.blockedBy(me.sub),
    ]);
    const notice = postingNotice(
      {
        closed: room.lockedAt !== null,
        silencedUntil: room.silencedUntil,
        suspended: standing.playBlocked,
      },
      new Date(),
    );
    return {
      conversationId,
      game: { key: room.gameKey, name: room.gameName },
      closed: room.lockedAt !== null,
      canPost: notice === null,
      notice,
      /** Only the caller's own blocks: live messages from these players are not shown. */
      hiddenUserIds,
      canModerate: isStaff(me),
    };
  }

  async messages(
    me: AuthedUser,
    conversationId: string,
    opts: { before?: string; after?: string; limit?: number },
  ) {
    await this.room(me, conversationId);
    const limit = Math.min(Math.max(opts.limit ?? 50, 1), 100);
    const m = schema.messages;
    const conditions = [eq(m.conversationId, conversationId)];
    const blocked = await this.blockedBy(me.sub);
    if (blocked.length > 0)
      conditions.push(or(isNull(m.senderId), notInArray(m.senderId, blocked))!);
    const before = decodeCursor(opts.before, cursorSchemas.timeId);
    const after = decodeCursor(opts.after, cursorSchemas.timeId);
    if (before) {
      const t = new Date(before.t);
      conditions.push(or(lt(m.createdAt, t), and(eq(m.createdAt, t), lt(m.id, before.id)))!);
    }
    if (after) {
      const t = new Date(after.t);
      conditions.push(or(gt(m.createdAt, t), and(eq(m.createdAt, t), gt(m.id, after.id)))!);
    }
    const rows = await db
      .select({ m, name: schema.users.displayName })
      .from(m)
      .leftJoin(schema.users, eq(schema.users.id, m.senderId))
      .where(and(...conditions))
      .orderBy(desc(m.createdAt), desc(m.id))
      .limit(limit + 1);
    const page = rows.slice(0, limit);
    const oldest = page[page.length - 1]?.m;
    return {
      messages: page.reverse().map((r) => toDto(r.m, r.name)),
      nextCursor:
        rows.length > limit && oldest
          ? encodeCursor({ t: oldest.createdAt.toISOString(), id: oldest.id })
          : null,
    };
  }

  async markRead(me: AuthedUser, conversationId: string): Promise<void> {
    await this.room(me, conversationId);
    const now = new Date();
    await db
      .insert(schema.conversationParticipants)
      .values({ conversationId, userId: me.sub, lastReadAt: now })
      .onConflictDoUpdate({
        target: [
          schema.conversationParticipants.conversationId,
          schema.conversationParticipants.userId,
        ],
        set: { lastReadAt: now },
      });
  }

  // ------------------------------------------------------------ sending

  async send(
    me: AuthedUser,
    conversationId: string,
    input: { body: string; clientMsgId: string },
    now: Date = new Date(),
  ): Promise<{ message: RoomMessageDto; deduped: boolean }> {
    const validation = validateBody(input.body);
    if (!validation.ok)
      throw new BadRequestException(
        validation.reason === 'empty' ? 'Message is empty' : 'Message is over 500 characters',
      );
    const room = await this.room(me, conversationId);
    const [sender] = await db
      .select({ name: schema.users.displayName })
      .from(schema.users)
      .where(eq(schema.users.id, me.sub));
    const name = sender?.name ?? null;

    // A retry of a stored message succeeds whatever has changed since.
    const stored = await this.findSent(db, me.sub, conversationId, input.clientMsgId);
    if (stored) return { message: toDto(stored, name), deduped: true };

    const notice = postingNotice(
      {
        closed: room.lockedAt !== null,
        silencedUntil: room.silencedUntil,
        suspended: (await getStanding(me.sub)).playBlocked,
      },
      now,
    );
    if (notice) throw new ForbiddenException(notice);

    const userOk = await allowChatSend(me.sub, now.getTime());
    const roomOk = await allowWindows(
      'rl:room',
      `${conversationId}:${me.sub}`,
      ROOM_LIMITS,
      now.getTime(),
    );
    if (!userOk || !roomOk)
      throw new HttpException(ROOM_COPY.tooFast, HttpStatus.TOO_MANY_REQUESTS);

    const filter = runKeywordFilter(validation.body);
    const result = await db.transaction(async (tx) => {
      // Serialises retries of one client message, as in match chat.
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${`${me.sub}:${input.clientMsgId}`}, 0))`,
      );
      const existing = await this.findSent(tx, me.sub, conversationId, input.clientMsgId);
      if (existing) return { row: existing, deduped: true };
      const [row] = await tx
        .insert(schema.messages)
        .values({
          id: uuidv7(),
          conversationId,
          senderId: me.sub,
          kind: 'user',
          body: validation.body,
          clientMsgId: input.clientMsgId,
          flagged: filter.flagged,
          createdAt: now,
        })
        .returning();
      if (filter.flagged) {
        await tx.insert(schema.chatFlags).values({
          id: uuidv7(),
          messageId: row!.id,
          messageCreatedAt: row!.createdAt,
          conversationId,
          categories: filter.categories,
          terms: filter.terms,
          filterVersion: FILTER_VERSION,
        });
      }
      return { row: row!, deduped: false };
    });

    const dto = toDto(result.row, name);
    if (!result.deduped)
      this.publisher.emit(communityRoom(conversationId), ServerEvents.RoomMessage, dto);
    return { message: dto, deduped: result.deduped };
  }

  private async findSent(
    conn: Tx | typeof db,
    senderId: string,
    conversationId: string,
    clientMsgId: string,
  ): Promise<MessageRow | null> {
    const m = schema.messages;
    const [row] = await conn
      .select()
      .from(m)
      .where(and(eq(m.senderId, senderId), eq(m.clientMsgId, clientMsgId)))
      .limit(1);
    if (row && row.conversationId !== conversationId)
      throw new ConflictException('clientMsgId already used');
    return row ?? null;
  }

  async report(
    me: AuthedUser,
    conversationId: string,
    messageId: string,
    input: { reason: ReportReason; note?: string },
    ip?: string,
  ) {
    await this.room(me, conversationId);
    return reportConversationMessage('room', me.sub, conversationId, messageId, input, ip);
  }

  // ------------------------------------------------------------ moderation (staff + MFA)

  /** Hides a message from every player. The original stays for reports. Audited. */
  async removeMessage(staff: AuthedUser, conversationId: string, messageId: string, ip?: string) {
    await this.room(staff, conversationId);
    const m = schema.messages;
    await db.transaction(async (tx) => {
      const rows = await tx
        .update(m)
        .set({ removedAt: new Date() })
        .where(and(eq(m.conversationId, conversationId), eq(m.id, messageId), isNull(m.removedAt)))
        .returning({ senderId: m.senderId, body: m.body });
      if (rows.length === 0) throw new NotFoundException('Message not found');
      await this.audit(tx, staff.sub, 'room.message_removed', 'message', messageId, ip, {
        conversationId,
        ...rows[0],
      });
    });
    this.publisher.emit(communityRoom(conversationId), ServerEvents.RoomMessageRemoved, {
      conversationId,
      messageId,
      body: ROOM_COPY.removed,
    });
    return { removed: true };
  }

  /** Stops one player posting in this room for a while; 0 minutes lifts it. Audited. */
  async silence(
    staff: AuthedUser,
    conversationId: string,
    input: { userId: string; minutes: number },
    ip?: string,
  ) {
    await this.room(staff, conversationId);
    const [target] = await db
      .select({ role: schema.users.role })
      .from(schema.users)
      .where(eq(schema.users.id, input.userId));
    if (!target) throw new NotFoundException('Player not found');
    if (target.role !== 'player') throw new BadRequestException('Staff cannot be paused here');
    const silencedUntil = input.minutes > 0 ? new Date(Date.now() + input.minutes * 60_000) : null;
    await db.transaction(async (tx) => {
      await tx
        .insert(schema.conversationParticipants)
        .values({ conversationId, userId: input.userId, silencedUntil })
        .onConflictDoUpdate({
          target: [
            schema.conversationParticipants.conversationId,
            schema.conversationParticipants.userId,
          ],
          set: { silencedUntil },
        });
      await this.audit(tx, staff.sub, 'room.player_silenced', 'user', input.userId, ip, {
        conversationId,
        minutes: input.minutes,
      });
    });
    return { silencedUntil: silencedUntil?.toISOString() ?? null };
  }

  /** Closes or reopens a room. History stays readable. Audited. */
  async setClosed(staff: AuthedUser, conversationId: string, closed: boolean, ip?: string) {
    await this.room(staff, conversationId);
    await db.transaction(async (tx) => {
      await tx
        .update(schema.conversations)
        .set({ lockedAt: closed ? new Date() : null })
        .where(eq(schema.conversations.id, conversationId));
      await this.audit(
        tx,
        staff.sub,
        closed ? 'room.closed' : 'room.reopened',
        'conversation',
        conversationId,
        ip,
      );
    });
    this.publisher.emit(communityRoom(conversationId), ServerEvents.RoomChanged, {
      conversationId,
    });
    return { closed };
  }

  private async audit(
    tx: Tx,
    actorId: string,
    action: string,
    objectType: string,
    objectId: string,
    ip?: string,
    after?: Record<string, unknown>,
  ) {
    await tx.insert(schema.auditLog).values({
      id: uuidv7(),
      actorId,
      action,
      objectType,
      objectId,
      after: after ?? null,
      ip: ip ?? null,
    });
  }
}
