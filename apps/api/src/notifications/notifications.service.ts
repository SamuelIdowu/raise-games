import {
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
} from '@nestjs/common';
import {
  and,
  count,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  or,
  sql,
} from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { db, schema } from '../db/client';
import { env } from '../config/env.instance';
import type { AuthedUser } from '../auth/jwt-auth.guard';
import { confirmedEmailOwner, EMAIL_IN_USE } from '../auth/email-owner';
import { OutboxRelay, type OutboxEvent } from '../realtime/outbox-relay';
import { RealtimePublisher } from '../realtime/realtime.publisher';
import { ServerEvents, userRoom } from '../realtime/realtime.events';
import { cursorSchemas, decodeCursor, encodeCursor } from '../shared/cursor';
import {
  CATALOG,
  NOTIFICATION_TYPES,
  STAFF_NOTIFICATION_TYPES,
  quietUntil,
  render,
  type NotificationType,
  type Params,
} from './catalog';
import { sendVerificationEmail, startVerification } from './email-verification';
import {
  WebPushChannel,
  emailChannelFromEnv,
  type EmailChannel,
  type OutboundMessage,
  type PushChannel,
} from './channels';
import { expiringNoticeLeadMs, lagosClock } from '../challenges/acceptance';

export type Channel = 'push' | 'email';

/** Outbox events this consumer turns into notifications (F11.2). */
export const NOTIFICATION_EVENT_TYPES = new Set([
  'challenge.created',
  'challenge.accepted',
  'challenge.declined',
  'challenge.cancelled',
  'challenge.expired',
  'match.voided',
  'result.submitted',
  'noshow.reported',
  'match.confirmed',
  'dispute.opened',
  'dispute.ruled',
  'message.created',
  'sanction.applied',
  'friend.requested',
  'friend.accepted',
  'wallet.deposit_received',
  'wallet.winnings_available',
  'withdrawal.updated',
  'kyc.result',
  // Stage 3: tournaments.
  'tournament.match_ready',
  'tournament.check_in_open',
  'tournament.eliminated',
  'tournament.completed',
  'tournament.prize_won',
  'tournament.cancelled',
  'tournament.submitted',
  'tournament.approved',
  'tournament.rejected',
  'organizer.reviewed',
]);

/** String ids from an event payload array. */
function strings(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
}

/**
 * A new consumer replays the relay's 7-day lookback. Notifications about week-old events
 * are noise, so events older than this are acknowledged without notifying.
 */
export const STALE_EVENT_MS = 60 * 60 * 1000;

/** Board alerts: at most one push or email per game in this long (tester feedback 1d). */
export const BOARD_PUSH_GAP_MS = 30 * 60 * 1000;

export interface NotificationDto {
  id: string;
  type: NotificationType;
  icon: string;
  title: string;
  body: string;
  link: string;
  params: Params;
  count: number;
  read: boolean;
  createdAt: string;
}

interface Draft {
  userId: string;
  type: NotificationType;
  sourceKey: string;
  params: Params;
  /** Batching key (new messages per conversation). */
  groupKey?: string;
}

export interface Scheduler {
  /** Queue an outbound delivery, optionally delayed (quiet hours). */
  schedule(notificationId: string, channel: Channel, delayMs: number): Promise<boolean>;
}

function toDto(row: typeof schema.notifications.$inferSelect): NotificationDto {
  const type = row.type as NotificationType;
  return {
    id: row.id,
    type,
    icon: CATALOG[type]?.icon ?? 'info',
    title: row.title,
    body: row.body,
    link: row.link,
    params: row.params as Params,
    count: row.groupCount,
    read: row.readAt !== null,
    createdAt: row.createdAt.toISOString(),
  };
}

/**
 * Notification service (Sprint 11, F11.1). Outbox event → recipients → `notifications` row
 * (source of record, deduped per recipient + event + type) → in-app socket emit right away
 * → push/email per preference, through BullMQ with retries and backoff, delayed by quiet
 * hours unless the type is critical. Every outbound try writes a `delivery_attempts` row.
 */
@Injectable()
export class NotificationsService implements OnModuleInit {
  private readonly logger = new Logger(NotificationsService.name);
  readonly push: PushChannel = new WebPushChannel();
  readonly email: EmailChannel = emailChannelFromEnv();
  private scheduler: Scheduler | null = null;

  constructor(
    private readonly relay: OutboxRelay,
    private readonly publisher: RealtimePublisher,
  ) {}

  onModuleInit(): void {
    this.relay.register({
      name: 'notifications',
      matches: (type) => NOTIFICATION_EVENT_TYPES.has(type),
      handle: (event) => this.fromEvent(event).then(() => undefined),
    });
  }

  /** The BullMQ worker registers itself; without it deliveries run inline (tests, Redis down). */
  useScheduler(scheduler: Scheduler | null): void {
    this.scheduler = scheduler;
  }

  // ------------------------------------------------------------ event mapping

  async fromEvent(event: OutboxEvent, now: Date = new Date()): Promise<NotificationDto[]> {
    if (now.getTime() - event.createdAt.getTime() > STALE_EVENT_MS) return [];
    const drafts = await this.draftsFor(event);
    const created: NotificationDto[] = [];
    for (const draft of drafts) {
      const n = await this.create(draft);
      if (n) created.push(n);
    }
    return created;
  }

  private async draftsFor(event: OutboxEvent): Promise<Draft[]> {
    const p = (event.payload ?? {}) as Record<string, unknown>;
    const str = (k: string) => (typeof p[k] === 'string' ? (p[k] as string) : null);
    const key = event.id;

    switch (event.type) {
      case 'challenge.created': {
        // Direct: the one target. Group: every invited player.
        const group = Array.isArray(p.targetPlayerIds)
          ? (p.targetPlayerIds as unknown[]).filter((x): x is string => typeof x === 'string')
          : [];
        const targets = group.length > 0 ? group : [str('targetPlayerId')].filter(Boolean);
        if (targets.length === 0) return this.boardDrafts(str('challengeId')!, key);
        const ctx = await this.challengeContext(str('challengeId')!);
        const from = await this.nameOf(ctx.posterId);
        return targets.map((userId) => ({
          userId: userId as string,
          type: 'challenge_received' as const,
          sourceKey: key,
          params: { from, game: ctx.game },
        }));
      }
      case 'challenge.accepted': {
        const ctx = await this.challengeContext(str('challengeId')!);
        return [
          {
            userId: ctx.posterId,
            type: 'challenge_accepted',
            sourceKey: key,
            params: {
              opponent: await this.nameOf(str('acceptorId')),
              game: ctx.game,
              matchId: str('matchId'),
            },
          },
        ];
      }
      case 'challenge.declined': {
        if (p.closed !== true) return []; // open-board declines are not news to the poster
        const ctx = await this.challengeContext(str('challengeId')!);
        return [
          {
            userId: ctx.posterId,
            type: 'challenge_declined',
            sourceKey: key,
            params: { opponent: await this.nameOf(str('declinedBy')), game: ctx.game },
          },
        ];
      }
      case 'challenge.expired': {
        const ctx = await this.challengeContext(str('challengeId')!);
        if (ctx.competitionId) return [];
        return [
          {
            userId: ctx.posterId,
            type: 'challenge_expired',
            sourceKey: key,
            params: { game: ctx.game, refunded: ctx.stake > 0 ? 1 : 0 },
          },
        ];
      }
      case 'challenge.cancelled': {
        const ctx = await this.challengeContext(str('challengeId')!);
        if (ctx.competitionId) return [];
        const matchId = str('matchId');
        if (p.lateCancel === true && matchId) {
          // An agreed match was called off: the other player must know.
          const by = str('cancelledBy');
          const opponent = await this.nameOf(by);
          return (await this.sidesOf(matchId))
            .filter((u) => u !== by)
            .map((userId) => ({
              userId,
              type: 'match_cancelled' as const,
              sourceKey: key,
              params: { opponent, game: ctx.game, matchId },
            }));
        }
        const from = await this.nameOf(ctx.posterId);
        const drafts: Draft[] = (await this.unansweredTargets(str('challengeId')!)).map(
          (userId) => ({
            userId,
            type: 'challenge_cancelled' as const,
            sourceKey: key,
            params: {
              from,
              game: ctx.game,
              reason: typeof p.reason === 'string' ? p.reason : null,
            },
          }),
        );
        if (p.reason === 'overlap') {
          drafts.push({
            userId: ctx.posterId,
            type: 'challenge_closed',
            sourceKey: key,
            params: {
              game: ctx.game,
              time: lagosClock(ctx.startsAt),
              refunded: ctx.stake > 0 ? 1 : 0,
            },
          });
        }
        return drafts;
      }
      case 'match.voided': {
        if (p.reason !== 'unplayed') return []; // moderator voids are explained in the room
        const matchId = str('matchId') ?? event.subjectId;
        const sides = await this.sidesOf(matchId);
        const game = await this.gameOfMatch(matchId);
        const names = new Map(
          await Promise.all(sides.map(async (u) => [u, await this.nameOf(u)] as const)),
        );
        return sides.map((userId) => ({
          userId,
          type: 'match_voided_unplayed' as const,
          sourceKey: key,
          params: {
            game,
            matchId,
            opponent: names.get(sides.find((u) => u !== userId) ?? '') ?? 'your opponent',
          },
        }));
      }
      case 'result.submitted':
      case 'noshow.reported': {
        const matchId = str('matchId') ?? event.subjectId;
        const submitter = str('submitterId');
        const recipients = (await this.sidesOf(matchId)).filter((u) => u !== submitter);
        const type: NotificationType =
          event.type === 'noshow.reported' ? 'no_show_reported' : 'result_needs_confirmation';
        const opponent = await this.nameOf(submitter);
        return recipients.map((userId) => ({
          userId,
          type,
          sourceKey: key,
          params: { opponent, matchId },
        }));
      }
      case 'match.confirmed': {
        if (p.via !== 'auto_timeout') return [];
        const matchId = str('matchId') ?? event.subjectId;
        return (await this.sidesOf(matchId)).map((userId) => ({
          userId,
          type: 'result_auto_confirmed' as const,
          sourceKey: key,
          params: { matchId },
        }));
      }
      case 'dispute.opened':
      case 'dispute.ruled': {
        const matchId = str('matchId')!;
        const type: NotificationType =
          event.type === 'dispute.ruled' ? 'dispute_ruled' : 'dispute_opened';
        const opener = str('openedBy');
        return (await this.sidesOf(matchId))
          .filter((u) => u !== opener) // the opener knows; the other player must
          .map((userId) => ({ userId, type, sourceKey: key, params: { matchId } }));
      }
      case 'message.created': {
        if (p.scope === 'dm') {
          const conversationId = str('conversationId')!;
          const ids = Array.isArray(p.recipientIds) ? (p.recipientIds as string[]) : [];
          const muted = await this.mutedIn(conversationId, ids);
          const from = await this.nameOf(str('senderId'));
          return ids
            .filter((userId) => !muted.has(userId))
            .map((userId) => ({
              userId,
              type: 'new_direct_message' as const,
              sourceKey: key,
              params: { from, conversationId, count: 1 },
              groupKey: `dm:${conversationId}`,
            }));
        }
        const matchId = str('matchId')!;
        const ids = Array.isArray(p.recipientIds) ? (p.recipientIds as string[]) : [];
        const opponent = await this.nameOf(str('senderId'));
        return ids.map((userId) => ({
          userId,
          type: 'new_message' as const,
          sourceKey: key,
          params: { opponent, matchId, count: 1 },
          groupKey: `chat:${str('conversationId') ?? matchId}`,
        }));
      }
      case 'friend.requested':
      case 'friend.accepted': {
        const requested = event.type === 'friend.requested';
        // Requests go to the addressee; acceptances back to the requester.
        const to = str(requested ? 'addresseeId' : 'requesterId');
        const fromId = str(requested ? 'requesterId' : 'addresseeId');
        if (!to || !fromId) return [];
        return [
          {
            userId: to,
            type: requested ? ('friend_request' as const) : ('friend_accepted' as const),
            sourceKey: key,
            params: { from: await this.nameOf(fromId), userId: fromId },
          },
        ];
      }
      case 'sanction.applied': {
        const userId = str('userId');
        if (!userId) return [];
        return [
          { userId, type: 'sanction_applied', sourceKey: key, params: { summary: str('summary') } },
        ];
      }
      // Sprint 19: wallet events.
      case 'wallet.deposit_received':
      case 'wallet.winnings_available': {
        const userId = str('userId');
        if (!userId) return [];
        const type: NotificationType =
          event.type === 'wallet.deposit_received' ? 'deposit_received' : 'winnings_available';
        const amountMinor = typeof p.amountMinor === 'number' ? p.amountMinor : null;
        return [
          { userId, type, sourceKey: key, params: { amountMinor, currency: str('currency') } },
        ];
      }
      case 'kyc.result': {
        const userId = str('userId');
        const outcome = str('outcome');
        if (!userId || (outcome !== 'verified' && outcome !== 'rejected')) return [];
        return [{ userId, type: 'kyc_result', sourceKey: key, params: { outcome } }];
      }
      case 'withdrawal.updated': {
        const userId = str('userId');
        const status = str('status');
        // "approved" is followed at once by "processing"; one message is enough.
        if (!userId || !status || status === 'approved' || status === 'requested') return [];
        return [
          {
            userId,
            type: 'withdrawal_update',
            sourceKey: key,
            params: { status, withdrawalId: str('withdrawalId') },
          },
        ];
      }
      // Stage 3: tournaments.
      case 'tournament.match_ready': {
        const players = strings(p.participants);
        if (players.length !== 2) return [];
        const names = await Promise.all(players.map((u) => this.nameOf(u)));
        return players.map((userId, i) => ({
          userId,
          type: 'tournament_match_ready' as const,
          sourceKey: key,
          params: {
            title: str('title'),
            opponent: names[1 - i]!,
            matchId: str('matchId'),
            resultDeadline: str('resultDeadline'),
          },
        }));
      }
      case 'tournament.check_in_open':
        return strings(p.participants).map((userId) => ({
          userId,
          type: 'tournament_check_in' as const,
          sourceKey: key,
          params: {
            title: str('title'),
            tournamentId: str('tournamentId'),
            startsAt: str('startsAt'),
          },
        }));
      case 'tournament.eliminated': {
        const userId = str('userId');
        if (!userId) return [];
        return [
          {
            userId,
            type: 'tournament_eliminated',
            sourceKey: key,
            params: { title: str('title'), tournamentId: str('tournamentId') },
          },
        ];
      }
      case 'tournament.completed': {
        const tournamentId = str('tournamentId');
        if (!tournamentId) return [];
        const places = await db
          .select({
            userId: schema.tournamentEntries.userId,
            place: schema.tournamentEntries.finalPlace,
          })
          .from(schema.tournamentEntries)
          .where(eq(schema.tournamentEntries.tournamentId, tournamentId));
        const placeOf = new Map(places.map((r) => [r.userId, r.place]));
        return strings(p.participants).map((userId) => ({
          userId,
          type: 'tournament_completed' as const,
          sourceKey: key,
          params: { title: str('title'), tournamentId, place: placeOf.get(userId) ?? null },
        }));
      }
      case 'tournament.prize_won': {
        const userId = str('userId');
        if (!userId) return [];
        return [
          {
            userId,
            type: 'tournament_prize_won',
            sourceKey: key,
            params: {
              title: str('title'),
              amountMinor: typeof p.amountMinor === 'number' ? p.amountMinor : null,
              currency: str('currency'),
            },
          },
        ];
      }
      case 'tournament.cancelled':
        return strings(p.participants).map((userId) => ({
          userId,
          type: 'tournament_cancelled' as const,
          sourceKey: key,
          params: {
            title: str('title'),
            tournamentId: str('tournamentId'),
            reason: str('reason'),
            refunded: p.refunded === true ? 1 : 0,
          },
        }));
      case 'tournament.submitted': {
        const staff = await db
          .select({ id: schema.users.id })
          .from(schema.users)
          .where(
            and(inArray(schema.users.role, ['moderator', 'admin']), isNull(schema.users.deletedAt)),
          );
        const from = await this.nameOf(str('organizerId'));
        return staff.map((u) => ({
          userId: u.id,
          type: 'tournament_review_needed' as const,
          sourceKey: key,
          params: { title: str('title'), tournamentId: str('tournamentId'), from },
        }));
      }
      case 'tournament.approved':
      case 'tournament.rejected': {
        const userId = str('organizerId');
        if (!userId) return [];
        return [
          {
            userId,
            type: 'tournament_reviewed',
            sourceKey: key,
            params: {
              title: str('title'),
              tournamentId: str('tournamentId'),
              approved: event.type === 'tournament.approved' ? 1 : 0,
              note: str('note'),
            },
          },
        ];
      }
      case 'organizer.reviewed': {
        const userId = str('userId');
        if (!userId) return [];
        return [
          {
            userId,
            type: 'organizer_reviewed',
            sourceKey: key,
            params: { status: str('status'), note: str('note') },
          },
        ];
      }
      default:
        return [];
    }
  }

  private async challengeContext(challengeId: string) {
    const [row] = await db
      .select({
        posterId: schema.challenges.posterId,
        game: schema.games.name,
        gameId: schema.challenges.gameId,
        targetPlayerId: schema.challenges.targetPlayerId,
        competitionId: schema.challenges.competitionId,
        stake: schema.challenges.stakeAmountMinor,
        startsAt: schema.challenges.startsAt,
      })
      .from(schema.challenges)
      .innerJoin(schema.games, eq(schema.games.id, schema.challenges.gameId))
      .where(eq(schema.challenges.id, challengeId));
    if (!row) throw new Error(`challenge ${challengeId} not found`);
    return row;
  }

  /** Invited players (direct target or group members) who have not declined. */
  private async unansweredTargets(challengeId: string): Promise<string[]> {
    const [c] = await db
      .select({ targetPlayerId: schema.challenges.targetPlayerId })
      .from(schema.challenges)
      .where(eq(schema.challenges.id, challengeId));
    const group = await db
      .select({ userId: schema.challengeTargets.userId })
      .from(schema.challengeTargets)
      .where(
        and(
          eq(schema.challengeTargets.challengeId, challengeId),
          isNull(schema.challengeTargets.declinedAt),
        ),
      );
    if (group.length > 0) return group.map((g) => g.userId);
    return c?.targetPlayerId ? [c.targetPlayerId] : [];
  }

  /**
   * Open-board challenge → players of that game who switched on "new challenges" alerts.
   * Batched per game (groupKey): while one is unread, later ones update it in place and
   * are not pushed again, so a busy board sends at most one push until it is opened.
   * Once opened, the next alert for that game still waits out BOARD_PUSH_GAP_MS
   * (see create): it lands in the inbox but is not pushed or emailed.
   */
  private async boardDrafts(challengeId: string, sourceKey: string): Promise<Draft[]> {
    const ctx = await this.challengeContext(challengeId);
    if (ctx.competitionId) return [];
    const rows = await db
      .select({ userId: schema.notificationPreferences.userId })
      .from(schema.notificationPreferences)
      .innerJoin(
        schema.gameProfiles,
        and(
          eq(schema.gameProfiles.userId, schema.notificationPreferences.userId),
          eq(schema.gameProfiles.gameId, ctx.gameId),
          eq(schema.gameProfiles.boardAlerts, true),
        ),
      )
      .where(
        and(
          eq(schema.notificationPreferences.type, 'board_challenge_new'),
          or(
            eq(schema.notificationPreferences.push, true),
            eq(schema.notificationPreferences.email, true),
          ),
          sql`${schema.notificationPreferences.userId} <> ${ctx.posterId}`,
          sql`not exists (select 1 from user_blocks ub where (ub.blocker_id = ${ctx.posterId} and ub.blocked_id = ${schema.notificationPreferences.userId}) or (ub.blocker_id = ${schema.notificationPreferences.userId} and ub.blocked_id = ${ctx.posterId}))`,
        ),
      )
      .limit(500);
    if (rows.length === 0) return [];
    const from = await this.nameOf(ctx.posterId);
    return rows.map((r) => ({
      userId: r.userId,
      type: 'board_challenge_new' as const,
      sourceKey,
      params: { from, game: ctx.game },
      groupKey: `board:${ctx.gameId}`,
    }));
  }

  private async gameOfMatch(matchId: string): Promise<string> {
    const [row] = await db
      .select({ game: schema.games.name })
      .from(schema.matches)
      .innerJoin(schema.challenges, eq(schema.challenges.id, schema.matches.challengeId))
      .innerJoin(schema.games, eq(schema.games.id, schema.challenges.gameId))
      .where(eq(schema.matches.id, matchId));
    return row?.game ?? 'Your match';
  }

  private async sidesOf(matchId: string): Promise<string[]> {
    const rows = await db
      .select({ userId: schema.matchSides.userId })
      .from(schema.matchSides)
      .where(eq(schema.matchSides.matchId, matchId));
    return rows.map((r) => r.userId);
  }

  /** Recipients who muted this conversation (F14.4): no notification for them. */
  private async mutedIn(conversationId: string, userIds: string[]): Promise<Set<string>> {
    if (userIds.length === 0) return new Set();
    const rows = await db
      .select({ userId: schema.conversationParticipants.userId })
      .from(schema.conversationParticipants)
      .where(
        and(
          eq(schema.conversationParticipants.conversationId, conversationId),
          inArray(schema.conversationParticipants.userId, userIds),
          isNotNull(schema.conversationParticipants.mutedAt),
        ),
      );
    return new Set(rows.map((r) => r.userId));
  }

  private async nameOf(userId: string | null): Promise<string> {
    if (!userId) return 'Your opponent';
    const [u] = await db
      .select({ displayName: schema.users.displayName })
      .from(schema.users)
      .where(eq(schema.users.id, userId));
    return u?.displayName ?? 'Your opponent';
  }

  // ------------------------------------------------------------ creation

  /** Who may receive anything: active accounts that accepted the terms, not suspended. */
  private async eligible(userId: string, type: NotificationType): Promise<boolean> {
    // Consent lives in consent_records (the onboarding flow never sets
    // users.tos_version_accepted). Any accepted terms version counts: a policy bump must
    // not silence notices about a live match or dispute.
    const [u] = await db
      .select({
        deletedAt: schema.users.deletedAt,
        // Explicit names: Drizzle may render columns unqualified, and a bare "id" inside
        // the subquery would bind to consent_records.id.
        consented: sql<boolean>`exists (
          select 1 from consent_records cr
          where cr.user_id = "users"."id" and cr.terms_type = 'terms'
        )`,
      })
      .from(schema.users)
      .where(eq(schema.users.id, userId));
    if (!u || u.deletedAt || !u.consented) return false;
    if (type === 'sanction_applied') return true; // the suspended player must be told
    const now = new Date();
    const [sanction] = await db
      .select({ id: schema.sanctions.id })
      .from(schema.sanctions)
      .where(
        and(
          eq(schema.sanctions.userId, userId),
          isNull(schema.sanctions.revokedAt),
          lte(schema.sanctions.startsAt, now),
          or(isNull(schema.sanctions.endsAt), gt(schema.sanctions.endsAt, now)),
        ),
      )
      .limit(1);
    return !sanction;
  }

  async create(draft: Draft): Promise<NotificationDto | null> {
    if (!(await this.eligible(draft.userId, draft.type))) return null;
    const now = new Date();

    // Batching: an unread message notification for the same conversation is updated in
    // place ("3 new messages from …") instead of stacking a new row per message.
    if (draft.groupKey) {
      const [open] = await db
        .select()
        .from(schema.notifications)
        .where(
          and(
            eq(schema.notifications.userId, draft.userId),
            eq(schema.notifications.groupKey, draft.groupKey),
            isNull(schema.notifications.readAt),
          ),
        )
        .limit(1);
      // A redelivered event (outbox retry, or a fan-out that failed midway) must not count
      // twice: the grouped row remembers the last event it counted.
      if (open && (open.params as Params | null)?.lastKey === draft.sourceKey) return null;
      if (open) {
        const count = open.groupCount + 1;
        const params = { ...draft.params, count, lastKey: draft.sourceKey };
        const text = render(draft.type, params);
        const [row] = await db
          .update(schema.notifications)
          .set({ groupCount: count, params, title: text.title, body: text.body, updatedAt: now })
          .where(eq(schema.notifications.id, open.id))
          .returning();
        const dto = toDto(row!);
        await this.emitInApp(draft.userId, dto);
        return dto; // already pushed/emailed for this unread group
      }
    }

    const params = draft.groupKey ? { ...draft.params, lastKey: draft.sourceKey } : draft.params;
    const text = render(draft.type, params);
    const [row] = await db
      .insert(schema.notifications)
      .values({
        id: uuidv7(),
        userId: draft.userId,
        type: draft.type,
        sourceKey: draft.sourceKey,
        params,
        title: text.title,
        body: text.body,
        link: text.link,
        groupKey: draft.groupKey ?? null,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing({
        target: [
          schema.notifications.userId,
          schema.notifications.sourceKey,
          schema.notifications.type,
        ],
      })
      .returning();
    if (!row) return null; // duplicate event delivery: already notified

    const dto = toDto(row);
    await this.emitInApp(draft.userId, dto);
    await db
      .insert(schema.deliveryAttempts)
      .values({ id: uuidv7(), notificationId: row.id, channel: 'in_app', status: 'sent' });
    if (await this.boardPushTooSoon(draft, row.id, now)) return dto;
    await this.fanOut(row.id, draft.userId, draft.type, now);
    return dto;
  }

  /**
   * Board alerts push at most once per game per BOARD_PUSH_GAP_MS. A player who opens an
   * alert and sees another challenge posted a minute later gets it in the inbox only.
   */
  private async boardPushTooSoon(draft: Draft, rowId: string, now: Date): Promise<boolean> {
    if (draft.type !== 'board_challenge_new' || !draft.groupKey) return false;
    const [recent] = await db
      .select({ id: schema.notifications.id })
      .from(schema.notifications)
      .where(
        and(
          eq(schema.notifications.userId, draft.userId),
          eq(schema.notifications.groupKey, draft.groupKey),
          gt(schema.notifications.createdAt, new Date(now.getTime() - BOARD_PUSH_GAP_MS)),
          sql`${schema.notifications.id} <> ${rowId}`,
        ),
      )
      .limit(1);
    return Boolean(recent);
  }

  private async emitInApp(userId: string, dto: NotificationDto) {
    this.publisher.emit(userRoom(userId), ServerEvents.NotificationNew, dto);
    this.publisher.emit(userRoom(userId), ServerEvents.NotificationUnread, {
      unread: await this.unreadCount(userId),
    });
  }

  private async fanOut(notificationId: string, userId: string, type: NotificationType, now: Date) {
    const entry = CATALOG[type];
    const prefs = await this.preferencesFor(userId);
    const wanted: Channel[] = (['push', 'email'] as const).filter(
      (c) => entry.critical || prefs[type][c],
    );
    if (wanted.length === 0) return;

    const [settings] = await db
      .select()
      .from(schema.notificationSettings)
      .where(eq(schema.notificationSettings.userId, userId));
    const until = entry.critical || !settings ? null : quietUntil(now, settings);
    const delayMs = until ? until.getTime() - now.getTime() : 0;

    for (const channel of wanted) {
      if (delayMs > 0) {
        await db.insert(schema.deliveryAttempts).values({
          id: uuidv7(),
          notificationId,
          channel,
          status: 'deferred',
          detail: `quiet hours until ${until!.toISOString()}`,
        });
      }
      const queued = this.scheduler
        ? await this.scheduler.schedule(notificationId, channel, delayMs)
        : false;
      if (!queued && delayMs === 0) {
        // No queue (tests, Redis down): deliver once inline; failures are recorded.
        await this.deliver(notificationId, channel, 1).catch(() => undefined);
      }
    }
  }

  // ------------------------------------------------------------ delivery

  /**
   * Deliver one notification on one channel. Throws on a transient failure so BullMQ
   * retries with backoff; records every outcome in `delivery_attempts`.
   */
  async deliver(
    notificationId: string,
    channel: Channel,
    attempt: number,
  ): Promise<'sent' | 'skipped'> {
    const [n] = await db
      .select()
      .from(schema.notifications)
      .where(eq(schema.notifications.id, notificationId));
    if (!n) return 'skipped';
    const message: OutboundMessage = {
      title: n.title,
      body: n.body,
      url: new URL(n.link, env.APP_URL).toString(),
    };
    const record = (status: 'sent' | 'failed' | 'skipped', detail: string | null) =>
      db
        .insert(schema.deliveryAttempts)
        .values({ id: uuidv7(), notificationId, channel, status, attempt, detail });

    try {
      if (channel === 'push') {
        if (!this.push.enabled) {
          await record('skipped', 'web push not configured');
          return 'skipped';
        }
        const subs = await db
          .select()
          .from(schema.pushSubscriptions)
          .where(eq(schema.pushSubscriptions.userId, n.userId));
        if (subs.length === 0) {
          await record('skipped', 'no push subscription');
          return 'skipped';
        }
        let sent = 0;
        for (const s of subs) {
          const result = await this.push.send(
            { endpoint: s.endpoint, keys: s.keys as { p256dh: string; auth: string } },
            message,
          );
          if (result === 'gone') {
            await db.delete(schema.pushSubscriptions).where(eq(schema.pushSubscriptions.id, s.id));
          } else sent += 1;
        }
        await record(sent > 0 ? 'sent' : 'skipped', sent > 0 ? null : 'all subscriptions expired');
        return sent > 0 ? 'sent' : 'skipped';
      }

      const [u] = await db
        .select({ email: schema.users.email, verifiedAt: schema.users.emailVerifiedAt })
        .from(schema.users)
        .where(eq(schema.users.id, n.userId));
      if (!u?.email) {
        await record('skipped', 'no email address');
        return 'skipped';
      }
      // Audit #3: never email an address the player has not confirmed.
      if (!u.verifiedAt) {
        await record('skipped', 'email not confirmed');
        return 'skipped';
      }
      const result = await this.email.send(u.email, message);
      await record(result.status, result.status === 'skipped' ? result.reason : null);
      return result.status;
    } catch (error) {
      await record('failed', ((error as Error).message ?? String(error)).slice(0, 300));
      throw error;
    }
  }

  /**
   * Challenges about to expire (F11.2 "challenge expiring"): the poster, and invited players
   * who have not answered. The lead time scales with the window (acceptance.ts), so short
   * challenges are warned later. Idempotent per challenge and recipient.
   */
  async notifyExpiring(now: Date = new Date()): Promise<number> {
    const soon = await db
      .select({
        id: schema.challenges.id,
        posterId: schema.challenges.posterId,
        game: schema.games.name,
        createdAt: schema.challenges.createdAt,
        deadline: schema.challenges.acceptanceDeadline,
      })
      .from(schema.challenges)
      .innerJoin(schema.games, eq(schema.games.id, schema.challenges.gameId))
      .where(
        and(
          eq(schema.challenges.status, 'open'),
          isNull(schema.challenges.competitionId),
          gt(schema.challenges.acceptanceDeadline, now),
          lt(schema.challenges.acceptanceDeadline, new Date(now.getTime() + 3_600_000)),
        ),
      )
      .limit(500);
    let created = 0;
    for (const c of soon) {
      const left = c.deadline.getTime() - now.getTime();
      if (left > expiringNoticeLeadMs(c.createdAt, c.deadline)) continue;
      const minutes = Math.max(1, Math.round(left / 60_000));
      const from = await this.nameOf(c.posterId);
      const recipients: Draft[] = [
        {
          userId: c.posterId,
          type: 'challenge_expiring',
          sourceKey: `expiring:${c.id}`,
          params: { game: c.game, minutes },
        },
        ...(await this.unansweredTargets(c.id)).map((userId) => ({
          userId,
          type: 'challenge_expiring' as const,
          sourceKey: `expiring:${c.id}`,
          params: { game: c.game, minutes, from, role: 'target' },
        })),
      ];
      for (const draft of recipients) {
        if (await this.create(draft)) created += 1;
      }
    }
    return created;
  }

  /**
   * Matches nobody has played, two hours before they are voided (deadline = result
   * deadline, or start + 24h). Idempotent per match and player.
   */
  async notifyUnplayed(now: Date = new Date()): Promise<number> {
    const rows = await db.execute<{ id: string; deadline: Date; game: string }>(sql`
      select m.id, coalesce(m.result_deadline, m.scheduled_start_at + interval '24 hours') as deadline,
             g.name as game
      from matches m
      join challenges c on c.id = m.challenge_id
      join games g on g.id = c.game_id
      where m.status in ('accepted', 'in_progress', 'awaiting_result')
        and m.competition_id is null
        and not exists (select 1 from result_submissions rs where rs.match_id = m.id)
        and coalesce(m.result_deadline, m.scheduled_start_at + interval '24 hours')
            between ${now} and ${new Date(now.getTime() + 2 * 3_600_000)}
      limit 500`);
    let created = 0;
    for (const m of rows.rows) {
      const sides = await this.sidesOf(m.id);
      for (const userId of sides) {
        const opponent = await this.nameOf(sides.find((u) => u !== userId) ?? null);
        const n = await this.create({
          userId,
          type: 'match_unplayed_warning',
          sourceKey: `unplayed:${m.id}`,
          params: {
            game: m.game,
            opponent,
            matchId: m.id,
            deadline: new Date(m.deadline).toISOString(),
          },
        });
        if (n) created += 1;
      }
    }
    return created;
  }

  // ------------------------------------------------------------ reads & settings

  async list(viewer: AuthedUser, opts: { before?: string; limit?: number } = {}) {
    const limit = Math.min(Math.max(opts.limit ?? 30, 1), 100);
    const cursor = decodeCursor(opts.before, cursorSchemas.timeId);
    const n = schema.notifications;
    const rows = await db
      .select()
      .from(n)
      .where(
        and(
          eq(n.userId, viewer.sub),
          cursor
            ? or(
                lt(n.createdAt, new Date(cursor.t)),
                and(eq(n.createdAt, new Date(cursor.t)), lt(n.id, cursor.id)),
              )
            : undefined,
        ),
      )
      .orderBy(desc(n.createdAt), desc(n.id))
      .limit(limit + 1);
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return {
      items: page.map(toDto),
      nextCursor:
        rows.length > limit && last
          ? encodeCursor({ t: last.createdAt.toISOString(), id: last.id })
          : null,
      unread: await this.unreadCount(viewer.sub),
    };
  }

  async unreadCount(userId: string): Promise<number> {
    const [row] = await db
      .select({ n: count() })
      .from(schema.notifications)
      .where(and(eq(schema.notifications.userId, userId), isNull(schema.notifications.readAt)));
    return Number(row?.n ?? 0);
  }

  /** Mark some (or all) as read; every tab of this user gets the new count. */
  async markRead(viewer: AuthedUser, ids: string[] | 'all'): Promise<{ unread: number }> {
    const n = schema.notifications;
    await db
      .update(n)
      .set({ readAt: new Date() })
      .where(
        and(
          eq(n.userId, viewer.sub),
          isNull(n.readAt),
          ids === 'all' ? undefined : inArray(n.id, ids),
        ),
      );
    const unread = await this.unreadCount(viewer.sub);
    this.publisher.emit(userRoom(viewer.sub), ServerEvents.NotificationUnread, { unread });
    return { unread };
  }

  async preferencesFor(
    userId: string,
  ): Promise<Record<NotificationType, { push: boolean; email: boolean }>> {
    const rows = await db
      .select()
      .from(schema.notificationPreferences)
      .where(eq(schema.notificationPreferences.userId, userId));
    const out = {} as Record<NotificationType, { push: boolean; email: boolean }>;
    for (const type of NOTIFICATION_TYPES) {
      const row = rows.find((r) => r.type === type);
      out[type] = row ? { push: row.push, email: row.email } : { ...CATALOG[type].defaults };
    }
    return out;
  }

  async getSettings(viewer: AuthedUser) {
    const [settings] = await db
      .select()
      .from(schema.notificationSettings)
      .where(eq(schema.notificationSettings.userId, viewer.sub));
    const [u] = await db
      .select({ email: schema.users.email, verifiedAt: schema.users.emailVerifiedAt })
      .from(schema.users)
      .where(eq(schema.users.id, viewer.sub));
    const prefs = await this.preferencesFor(viewer.sub);
    return {
      types: NOTIFICATION_TYPES.filter(
        (type) => viewer.role !== 'player' || !STAFF_NOTIFICATION_TYPES.has(type),
      ).map((type) => ({
        type,
        group: CATALOG[type].group,
        critical: CATALOG[type].critical,
        ...prefs[type],
      })),
      quietHours: {
        startMinute: settings?.quietStartMinute ?? null,
        endMinute: settings?.quietEndMinute ?? null,
        timeZone: settings?.timeZone ?? 'Africa/Lagos',
      },
      email: u?.email ?? null,
      emailVerified: Boolean(u?.email && u.verifiedAt),
      push: { available: this.push.enabled, publicKey: this.push.publicKey },
      boardGames: await db
        .select({
          gameId: schema.gameProfiles.gameId,
          name: schema.games.name,
          on: schema.gameProfiles.boardAlerts,
        })
        .from(schema.gameProfiles)
        .innerJoin(schema.games, eq(schema.games.id, schema.gameProfiles.gameId))
        .where(eq(schema.gameProfiles.userId, viewer.sub))
        .orderBy(schema.games.name),
    };
  }

  async updateSettings(
    viewer: AuthedUser,
    input: {
      types?: Array<{ type: NotificationType; push: boolean; email: boolean }>;
      quietHours?: { startMinute: number | null; endMinute: number | null; timeZone: string };
      email?: string | null;
      boardGames?: Array<{ gameId: string; on: boolean }>;
    },
  ) {
    let confirmTo: { email: string; token: string } | null = null;
    await db.transaction(async (tx) => {
      for (const t of input.types ?? []) {
        if (CATALOG[t.type].critical) continue; // critical types cannot be switched off
        await tx
          .insert(schema.notificationPreferences)
          .values({ userId: viewer.sub, type: t.type, push: t.push, email: t.email })
          .onConflictDoUpdate({
            target: [schema.notificationPreferences.userId, schema.notificationPreferences.type],
            set: { push: t.push, email: t.email, updatedAt: new Date() },
          });
      }
      for (const g of input.boardGames ?? []) {
        // Only the player's own game profiles: an unknown game id changes nothing.
        await tx
          .update(schema.gameProfiles)
          .set({ boardAlerts: g.on, updatedAt: new Date() })
          .where(
            and(
              eq(schema.gameProfiles.userId, viewer.sub),
              eq(schema.gameProfiles.gameId, g.gameId),
            ),
          );
      }
      if (input.quietHours) {
        const q = input.quietHours;
        await tx
          .insert(schema.notificationSettings)
          .values({
            userId: viewer.sub,
            quietStartMinute: q.startMinute,
            quietEndMinute: q.endMinute,
            timeZone: q.timeZone,
          })
          .onConflictDoUpdate({
            target: schema.notificationSettings.userId,
            set: {
              quietStartMinute: q.startMinute,
              quietEndMinute: q.endMinute,
              timeZone: q.timeZone,
              updatedAt: new Date(),
            },
          });
      }
      if (input.email !== undefined) {
        const email = input.email?.trim().toLowerCase() || null;
        const [current] = await tx
          .select({ email: schema.users.email })
          .from(schema.users)
          .where(eq(schema.users.id, viewer.sub));
        if (current?.email !== email) {
          // One account per confirmed email: refuse an address another account confirmed.
          if (email && (await confirmedEmailOwner(email, viewer.sub, tx))) {
            throw new ConflictException(EMAIL_IN_USE);
          }
          // Audit #3: a new address is unconfirmed until its emailed link is opened.
          await tx
            .update(schema.users)
            .set({ email, emailVerifiedAt: null, updatedAt: new Date() })
            .where(eq(schema.users.id, viewer.sub));
          await tx
            .delete(schema.emailVerifications)
            .where(eq(schema.emailVerifications.userId, viewer.sub));
          if (email) confirmTo = { email, token: await startVerification(tx, viewer.sub, email) };
        }
      }
    });
    if (confirmTo) {
      const { email, token } = confirmTo;
      await sendVerificationEmail(this.email, email, token);
    }
    return this.getSettings(viewer);
  }

  /** Sends a fresh confirmation link for the current, unconfirmed address (audit #3). */
  async resendEmailConfirmation(viewer: AuthedUser): Promise<{ sent: boolean }> {
    const [u] = await db
      .select({ email: schema.users.email, verifiedAt: schema.users.emailVerifiedAt })
      .from(schema.users)
      .where(eq(schema.users.id, viewer.sub));
    if (!u?.email || u.verifiedAt) return { sent: false };
    const email = u.email;
    const token = await db.transaction((tx) => startVerification(tx, viewer.sub, email));
    await sendVerificationEmail(this.email, email, token);
    return { sent: true };
  }

  async subscribePush(
    viewer: AuthedUser,
    sub: { endpoint: string; keys: { p256dh: string; auth: string } },
  ) {
    await db
      .insert(schema.pushSubscriptions)
      .values({ id: uuidv7(), userId: viewer.sub, endpoint: sub.endpoint, keys: sub.keys })
      .onConflictDoUpdate({
        target: schema.pushSubscriptions.endpoint,
        set: { userId: viewer.sub, keys: sub.keys },
      });
  }

  async unsubscribePush(viewer: AuthedUser, endpoint: string) {
    await db
      .delete(schema.pushSubscriptions)
      .where(
        and(
          eq(schema.pushSubscriptions.userId, viewer.sub),
          eq(schema.pushSubscriptions.endpoint, endpoint),
        ),
      );
  }

  /** Ops counters for the M4 "failed notification delivery" alert. */
  async deliveryHealth(hours = 24) {
    const since = new Date(Date.now() - hours * 3_600_000);
    const rows = await db
      .select({
        channel: schema.deliveryAttempts.channel,
        status: schema.deliveryAttempts.status,
        n: count(),
      })
      .from(schema.deliveryAttempts)
      .where(gte(schema.deliveryAttempts.createdAt, since))
      .groupBy(schema.deliveryAttempts.channel, schema.deliveryAttempts.status);
    const [dead] = await db
      .select({ n: count() })
      .from(schema.outboxDeliveries)
      .where(
        and(
          eq(schema.outboxDeliveries.consumer, 'notifications'),
          eq(schema.outboxDeliveries.status, 'dead'),
        ),
      );
    return {
      windowHours: hours,
      attempts: rows.map((r) => ({ ...r, n: Number(r.n) })),
      deadEvents: Number(dead?.n ?? 0),
    };
  }

  /** Message threads for the Inbox Messages tab: the viewer's match chats, newest first. */
  async conversations(viewer: AuthedUser) {
    const rows = await db.execute<{
      conversation_id: string;
      match_id: string;
      last_body: string | null;
      last_kind: string | null;
      last_at: Date | null;
      last_read_at: Date | null;
      opponent: string | null;
      game: string;
    }>(sql`
      select c.id as conversation_id, c.match_id,
        lm.body as last_body, lm.kind as last_kind, lm.created_at as last_at,
        cp.last_read_at,
        (select u.display_name from match_sides s join users u on u.id = s.user_id
          where s.match_id = c.match_id and s.user_id <> ${viewer.sub} limit 1) as opponent,
        g.name as game
      from conversation_participants cp
      join conversations c on c.id = cp.conversation_id and c.scope = 'match'
      join matches m on m.id = c.match_id
      join challenges ch on ch.id = m.challenge_id
      join games g on g.id = ch.game_id
      left join lateral (
        select body, kind, created_at from messages where conversation_id = c.id
        order by created_at desc, id desc limit 1
      ) lm on true
      where cp.user_id = ${viewer.sub}
      order by lm.created_at desc nulls last
      limit 50`);
    return rows.rows.map((r) => ({
      conversationId: r.conversation_id,
      matchId: r.match_id,
      opponent: r.opponent ?? 'Opponent',
      game: r.game,
      lastMessage: r.last_body,
      lastIsSystem: r.last_kind === 'system',
      lastAt: r.last_at ? new Date(r.last_at).toISOString() : null,
      unread: Boolean(
        r.last_at && (!r.last_read_at || new Date(r.last_at) > new Date(r.last_read_at)),
      ),
    }));
  }

  async markConversationRead(viewer: AuthedUser, conversationId: string) {
    const updated = await db
      .update(schema.conversationParticipants)
      .set({ lastReadAt: new Date() })
      .where(
        and(
          eq(schema.conversationParticipants.conversationId, conversationId),
          eq(schema.conversationParticipants.userId, viewer.sub),
        ),
      )
      .returning({ id: schema.conversationParticipants.conversationId });
    if (updated.length === 0) throw new NotFoundException('Conversation not found');
  }
}
