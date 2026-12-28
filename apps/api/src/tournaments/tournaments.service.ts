import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { and, asc, desc, eq, inArray, isNotNull, isNull, lt, lte, or, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import type { AuthedUser } from '../auth/jwt-auth.guard';
import { db, schema } from '../db/client';
import type { Tx } from '../db/tx';
import { assertCanPlay } from '../moderation/standing';
import type { OutboxEvent } from '../realtime/outbox-relay';
import { cursorSchemas, decodeCursor, encodeCursor } from '../shared/cursor';
import { FlagsService } from '../wallet/flags.service';
import { WalletService } from '../wallet/wallet.service';
import {
  allowsDraw,
  createBracket,
  decide,
  isComplete,
  readyNodes,
  standings,
  type BracketNode,
  type BracketState,
  type FormatConfig,
  type NodeScore,
} from './engines';
import { TournamentMoneyService } from './tournament-money.service';
import {
  canCheckIn,
  canRegister,
  DRAFT_PROBLEM_TEXT,
  draftProblems,
  isFinished,
  matchTiming,
  needsReview,
  nextStatus,
  potAndFee,
  winsNeeded,
  type PrizeShare,
  type TournamentAction,
  type TournamentStatus,
} from './tournaments.rules';
import type {
  CreateTournamentRequest,
  FormatConfigInput,
  ListTournamentsQuery,
  UpdateTournamentRequest,
} from './tournaments.schemas';

type TournamentRow = typeof schema.tournaments.$inferSelect;
type EntryRow = typeof schema.tournamentEntries.$inferSelect;

/** Outbox events the bracket consumer handles. */
export const TOURNAMENT_EVENT_TYPES = [
  'match.confirmed',
  'match.forfeited',
  'match.voided',
  'dispute.ruled',
  'dispute.appeal_ruled',
] as const;

export const FLAG_TOURNAMENTS = 'tournaments';
export const FLAG_PAID_TOURNAMENTS = 'paid_tournaments';
export const FLAG_PLAYER_HOSTED = 'player_hosted_tournaments';

const ACTIVE_MATCH_STATES = [
  'accepted',
  'in_progress',
  'awaiting_result',
  'awaiting_confirmation',
] as const;
const LIVE_ENTRY_STATES = ['registered', 'checked_in'] as const;

export const TOURNAMENT_MESSAGES = {
  notFound: 'Tournament not found',
  disabled: 'Tournaments are not available yet.',
  paidDisabled: 'Paid tournaments are not available yet.',
  hostingDisabled: 'Hosting tournaments is not open to players yet.',
  notYours: 'Only the organizer can change this tournament.',
  notDraft: 'Only drafts can be edited.',
  registrationClosed: 'Registration is not open.',
  full: 'This tournament is full.',
  alreadyIn: 'You are already registered.',
  noProfile: 'Add your in-game ID for this game before registering.',
  notRegistered: 'You are not registered for this tournament.',
  checkInClosed: 'Check-in is not open.',
  cannotStart: 'This tournament cannot start yet.',
  finished: 'This tournament is already finished.',
  badTransition: 'That is not possible in the tournament’s current state.',
} as const;

export interface TournamentSummaryDto {
  id: string;
  title: string;
  game: { key: string; name: string };
  formatKey: string;
  format: string;
  scheduleMode: string;
  status: TournamentStatus;
  entryFeeMinor: number;
  currency: string;
  prizePoolMinor: number;
  players: number;
  minPlayers: number;
  maxPlayers: number;
  registrationOpensAt: string;
  registrationClosesAt: string;
  startsAt: string;
  organizer: { id: string; displayName: string | null };
}

export interface TournamentDetailDto extends TournamentSummaryDto {
  description: string;
  rules: string;
  formatConfig: FormatConfigInput;
  roundHours: number | null;
  checkInMinutes: number | null;
  prizeTable: PrizeShare[];
  currentRound: number;
  cancelReason: string | null;
  reviewNote: string | null;
  attentionReason: string | null;
  settledAt: string | null;
  isOrganizer: boolean;
  me: {
    entryId: string;
    status: string;
    seed: number | null;
    finalPlace: number | null;
    prizeMinor: number | null;
    nextMatchId: string | null;
  } | null;
  entries: Array<{
    entryId: string;
    userId: string;
    displayName: string | null;
    status: string;
    seed: number | null;
    finalPlace: number | null;
    prizeMinor: number | null;
  }>;
  bracket: {
    nodes: Array<
      Pick<BracketNode, 'key' | 'bracket' | 'round' | 'position' | 'status' | 'draw' | 'score'> & {
        a: string | null;
        b: string | null;
        winner: string | null;
        matchIds: string[];
      }
    >;
    totalRounds: number;
  } | null;
  standings: ReturnType<typeof standings> | null;
}

@Injectable()
export class TournamentsService {
  private readonly logger = new Logger(TournamentsService.name);

  constructor(
    private readonly flags: FlagsService,
    private readonly wallet: WalletService,
    private readonly money: TournamentMoneyService,
  ) {}

  // ===================================================================== access

  private async jurisdictionOf(userId: string): Promise<string | null> {
    const [u] = await db
      .select({ state: schema.users.jurisdictionState })
      .from(schema.users)
      .where(eq(schema.users.id, userId));
    return u?.state ?? null;
  }

  private async assertEnabled(
    userId: string,
    flag = FLAG_TOURNAMENTS,
    message: string = TOURNAMENT_MESSAGES.disabled,
  ) {
    const jurisdiction = await this.jurisdictionOf(userId);
    if (!(await this.flags.isEnabled(flag, { jurisdiction }))) {
      throw new ForbiddenException({ code: 'feature_disabled', message });
    }
  }

  static isStaff(user: Pick<AuthedUser, 'role'>): boolean {
    return user.role === 'admin' || user.role === 'moderator';
  }

  /**
   * Anyone may host while the `player_hosted_tournaments` flag is on (owner decision
   * 2026-12-01; no organizer application needed). Staff always can. Player-hosted events
   * with an entry fee go to staff review before registration opens (decision 2026-12-26).
   */
  async canHost(user: AuthedUser): Promise<boolean> {
    const jurisdiction = await this.jurisdictionOf(user.sub);
    // Off for everyone, staff included: otherwise the form opens and only fails on save.
    if (!(await this.flags.isEnabled(FLAG_TOURNAMENTS, { jurisdiction }))) return false;
    if (TournamentsService.isStaff(user)) return true;
    return this.flags.isEnabled(FLAG_PLAYER_HOSTED, { jurisdiction });
  }

  private async assertCanHost(user: AuthedUser): Promise<void> {
    if (!(await this.canHost(user))) {
      throw new ForbiddenException({
        code: 'hosting_disabled',
        message: TOURNAMENT_MESSAGES.hostingDisabled,
      });
    }
  }

  private async load(id: string, conn: Tx | typeof db = db, lock = false): Promise<TournamentRow> {
    const q = conn.select().from(schema.tournaments).where(eq(schema.tournaments.id, id));
    const [t] = lock ? await q.for('update') : await q;
    if (!t) throw new NotFoundException(TOURNAMENT_MESSAGES.notFound);
    return t;
  }

  private assertOrganizer(user: AuthedUser, t: TournamentRow): void {
    if (t.organizerId !== user.sub && !TournamentsService.isStaff(user)) {
      throw new ForbiddenException(TOURNAMENT_MESSAGES.notYours);
    }
  }

  private move(t: TournamentRow, action: TournamentAction, skipReview = false): TournamentStatus {
    const to = nextStatus(t.status, action, { skipReview });
    if (!to) throw new ConflictException(TOURNAMENT_MESSAGES.badTransition);
    return to;
  }

  private async audit(tx: Tx, actorId: string | null, action: string, id: string, after: unknown) {
    await tx.insert(schema.auditLog).values({
      id: uuidv7(),
      actorId,
      action,
      objectType: 'tournament',
      objectId: id,
      after: after as object,
    });
  }

  private async emit(tx: Tx, type: string, subjectId: string, payload: Record<string, unknown>) {
    await tx.insert(schema.outboxEvents).values({ id: uuidv7(), type, subjectId, payload });
  }

  // ===================================================================== drafts

  async create(user: AuthedUser, input: CreateTournamentRequest): Promise<{ id: string }> {
    await this.assertEnabled(user.sub);
    await this.assertCanHost(user);
    const { gameId, formatId } = await this.resolveGame(input.gameKey, input.formatKey);
    const feeScheduleVersion = await this.feeVersionFor(
      user.sub,
      input.entryFeeMinor,
      input.currency,
    );
    const id = uuidv7();
    await db.transaction(async (tx) => {
      await tx.insert(schema.tournaments).values({
        id,
        organizerId: user.sub,
        gameId,
        formatId,
        title: input.title,
        description: input.description,
        rules: input.rules,
        format: input.format,
        formatConfig: input.formatConfig,
        scheduleMode: input.scheduleMode,
        roundHours: input.roundHours,
        checkInMinutes: input.checkInMinutes ?? null,
        minPlayers: input.minPlayers,
        maxPlayers: input.maxPlayers,
        entryFeeMinor: input.entryFeeMinor,
        currency: input.currency,
        feeScheduleVersion,
        prizeTable: input.prizeTable,
        registrationOpensAt: new Date(input.registrationOpensAt),
        registrationClosesAt: new Date(input.registrationClosesAt),
        startsAt: new Date(input.startsAt),
      });
      await this.audit(tx, user.sub, 'tournament.created', id, { title: input.title });
    });
    return { id };
  }

  async update(user: AuthedUser, id: string, input: UpdateTournamentRequest): Promise<void> {
    const t = await this.load(id);
    this.assertOrganizer(user, t);
    if (t.status !== 'draft') throw new ConflictException(TOURNAMENT_MESSAGES.notDraft);
    const set: Partial<typeof schema.tournaments.$inferInsert> = { updatedAt: new Date() };
    if (input.gameKey !== undefined || input.formatKey !== undefined) {
      const game = input.gameKey ?? (await this.gameKeyOf(t.gameId));
      const fmt = input.formatKey ?? (await this.formatKeyOf(t.formatId));
      Object.assign(set, await this.resolveGame(game, fmt));
    }
    const copy = [
      'title',
      'description',
      'rules',
      'format',
      'formatConfig',
      'scheduleMode',
      'roundHours',
      'checkInMinutes',
      'minPlayers',
      'maxPlayers',
      'currency',
      'prizeTable',
    ] as const;
    for (const k of copy)
      if (input[k] !== undefined) (set as Record<string, unknown>)[k] = input[k];
    for (const k of ['registrationOpensAt', 'registrationClosesAt', 'startsAt'] as const) {
      if (input[k] !== undefined) set[k] = new Date(input[k]);
    }
    if (input.entryFeeMinor !== undefined || input.currency !== undefined) {
      const fee = input.entryFeeMinor ?? t.entryFeeMinor;
      set.entryFeeMinor = fee;
      set.feeScheduleVersion = await this.feeVersionFor(
        user.sub,
        fee,
        input.currency ?? t.currency,
      );
    }
    await db
      .update(schema.tournaments)
      .set({ ...set, version: sql`${schema.tournaments.version} + 1` })
      .where(and(eq(schema.tournaments.id, id), eq(schema.tournaments.status, 'draft')));
  }

  /** Organizer submits a draft: paid player-hosted events go to review, the rest open at once. */
  async submit(user: AuthedUser, id: string): Promise<{ status: TournamentStatus }> {
    await this.assertEnabled(user.sub);
    // Free events open without a staff check, so a suspended player is stopped here.
    if (!TournamentsService.isStaff(user)) await assertCanPlay(user.sub);
    return db.transaction(async (tx) => {
      const t = await this.load(id, tx, true);
      this.assertOrganizer(user, t);
      this.assertValid(t);
      const hostIsStaff = await this.userIsStaff(tx, t.organizerId);
      const to = this.move(t, 'submit', !needsReview(t, hostIsStaff));
      const now = new Date();
      await tx
        .update(schema.tournaments)
        .set({
          status: to,
          reviewedAt: hostIsStaff ? now : null,
          reviewedById: hostIsStaff ? t.organizerId : null,
          updatedAt: now,
          version: sql`${schema.tournaments.version} + 1`,
        })
        .where(eq(schema.tournaments.id, id));
      await this.audit(tx, user.sub, 'tournament.submitted', id, { status: to });
      if (to === 'registration_open') await this.emitPublished(tx, t);
      else
        await this.emit(tx, 'tournament.submitted', id, {
          tournamentId: id,
          title: t.title,
          organizerId: t.organizerId,
        });
      return { status: to };
    });
  }

  /** Staff approve or reject a player-hosted tournament. */
  async review(staff: AuthedUser, id: string, approve: boolean, note?: string) {
    return db.transaction(async (tx) => {
      const t = await this.load(id, tx, true);
      const to = this.move(t, approve ? 'approve' : 'reject');
      if (approve) this.assertValid(t);
      const now = new Date();
      await tx
        .update(schema.tournaments)
        .set({
          status: to,
          reviewedAt: now,
          reviewedById: staff.sub,
          reviewNote: note ?? null,
          updatedAt: now,
          version: sql`${schema.tournaments.version} + 1`,
        })
        .where(eq(schema.tournaments.id, id));
      await this.audit(tx, staff.sub, approve ? 'tournament.approved' : 'tournament.rejected', id, {
        note: note ?? null,
      });
      await this.emit(tx, approve ? 'tournament.approved' : 'tournament.rejected', id, {
        tournamentId: id,
        title: t.title,
        organizerId: t.organizerId,
        note: note ?? null,
      });
      if (approve) await this.emitPublished(tx, t);
      return { status: to };
    });
  }

  private assertValid(t: TournamentRow): void {
    const cfg = (t.formatConfig ?? {}) as FormatConfigInput;
    const draft = {
      format: t.format,
      scheduleMode: t.scheduleMode,
      minPlayers: t.minPlayers,
      maxPlayers: t.maxPlayers,
      entryFeeMinor: t.entryFeeMinor,
      prizeTable: t.prizeTable as PrizeShare[],
      registrationOpensAt: t.registrationOpensAt,
      registrationClosesAt: t.registrationClosesAt,
      startsAt: t.startsAt,
      roundHours: t.roundHours ?? undefined,
      checkInMinutes: t.checkInMinutes ?? undefined,
      swissRounds: cfg.swissRounds,
      bestOf: cfg.bestOf,
    };
    const problems = draftProblems(draft, new Date());
    if (problems.length > 0) {
      throw new BadRequestException({
        code: 'invalid_tournament',
        message: problems.map((x) => DRAFT_PROBLEM_TEXT[x]).join(' '),
        problems,
      });
    }
  }

  private async emitPublished(tx: Tx, t: TournamentRow) {
    await this.emit(tx, 'tournament.published', t.id, {
      tournamentId: t.id,
      title: t.title,
      organizerId: t.organizerId,
      gameId: t.gameId,
    });
  }

  private async userIsStaff(tx: Tx, userId: string): Promise<boolean> {
    const [u] = await tx
      .select({ role: schema.users.role })
      .from(schema.users)
      .where(eq(schema.users.id, userId));
    return u?.role === 'admin' || u?.role === 'moderator';
  }

  private async resolveGame(gameKey: string, formatKey: string) {
    const [row] = await db
      .select({ gameId: schema.games.id, formatId: schema.gameFormats.id })
      .from(schema.games)
      .innerJoin(schema.gameFormats, eq(schema.gameFormats.gameId, schema.games.id))
      .where(
        and(
          eq(schema.games.key, gameKey),
          eq(schema.gameFormats.key, formatKey),
          eq(schema.games.status, 'enabled'),
          eq(schema.gameFormats.status, 'enabled'),
        ),
      )
      .limit(1);
    if (!row) throw new BadRequestException('Unknown game or format');
    return row;
  }

  private async gameKeyOf(gameId: string): Promise<string> {
    const [g] = await db
      .select({ key: schema.games.key })
      .from(schema.games)
      .where(eq(schema.games.id, gameId));
    return g!.key;
  }

  private async formatKeyOf(formatId: string): Promise<string> {
    const [f] = await db
      .select({ key: schema.gameFormats.key })
      .from(schema.gameFormats)
      .where(eq(schema.gameFormats.id, formatId));
    return f!.key;
  }

  private async feeVersionFor(
    userId: string,
    entryFeeMinor: number,
    currency: string,
  ): Promise<number> {
    if (entryFeeMinor > 0) {
      await this.assertEnabled(userId, FLAG_PAID_TOURNAMENTS, TOURNAMENT_MESSAGES.paidDisabled);
    }
    return this.wallet.feeScheduleVersionFor(currency, entryFeeMinor);
  }

  // ===================================================================== reads

  async list(viewerId: string, q: ListTournamentsQuery) {
    const t = schema.tournaments;
    const cursor = decodeCursor(q.cursor, cursorSchemas.createdAtId);
    const conds = [];
    if (q.view === 'upcoming') conds.push(inArray(t.status, ['registration_open', 'check_in']));
    if (q.view === 'live') conds.push(eq(t.status, 'in_progress'));
    if (q.view === 'past') conds.push(inArray(t.status, ['completed', 'cancelled']));
    if (q.view === 'hosting') conds.push(eq(t.organizerId, viewerId));
    if (q.view === 'mine') {
      conds.push(
        sql`exists (select 1 from tournament_entries te where te.tournament_id = ${t.id} and te.user_id = ${viewerId} and te.status <> 'withdrawn')`,
      );
    }
    if (q.game) conds.push(eq(schema.games.key, q.game));
    if (cursor) {
      const at = new Date(cursor.createdAt);
      conds.push(or(lt(t.createdAt, at), and(eq(t.createdAt, at), lt(t.id, cursor.id))));
    }
    const rows = await this.summaryQuery()
      .where(and(...conds))
      .orderBy(desc(t.createdAt), desc(t.id))
      .limit(q.limit + 1);
    const page = rows.slice(0, q.limit);
    const last = page[page.length - 1];
    return {
      items: page.map((r) => this.toSummary(r)),
      nextCursor:
        rows.length > q.limit && last
          ? encodeCursor({ createdAt: last.t.createdAt.toISOString(), id: last.t.id })
          : null,
    };
  }

  private summaryQuery() {
    const t = schema.tournaments;
    return db
      .select({
        t,
        gameKey: schema.games.key,
        gameName: schema.games.name,
        formatKey: schema.gameFormats.key,
        organizerName: schema.users.displayName,
        players: sql<number>`(select count(*)::int from tournament_entries te where te.tournament_id = ${t.id} and te.status not in ('withdrawn'))`,
      })
      .from(t)
      .innerJoin(schema.games, eq(schema.games.id, t.gameId))
      .innerJoin(schema.gameFormats, eq(schema.gameFormats.id, t.formatId))
      .innerJoin(schema.users, eq(schema.users.id, t.organizerId));
  }

  private toSummary(r: {
    t: TournamentRow;
    gameKey: string;
    gameName: string;
    formatKey: string;
    organizerName: string | null;
    players: number;
  }): TournamentSummaryDto {
    const { t } = r;
    return {
      id: t.id,
      title: t.title,
      game: { key: r.gameKey, name: r.gameName },
      formatKey: r.formatKey,
      format: t.format,
      scheduleMode: t.scheduleMode,
      status: t.status,
      entryFeeMinor: t.entryFeeMinor,
      currency: t.currency,
      // Estimate before settlement: what the current field would pay, before the fee.
      prizePoolMinor: potAndFee(t.entryFeeMinor, r.players, 0).pot,
      players: r.players,
      minPlayers: t.minPlayers,
      maxPlayers: t.maxPlayers,
      registrationOpensAt: t.registrationOpensAt.toISOString(),
      registrationClosesAt: t.registrationClosesAt.toISOString(),
      startsAt: t.startsAt.toISOString(),
      organizer: { id: t.organizerId, displayName: r.organizerName },
    };
  }

  async get(id: string, viewer: AuthedUser): Promise<TournamentDetailDto> {
    const [r] = await this.summaryQuery().where(eq(schema.tournaments.id, id));
    if (!r) throw new NotFoundException(TOURNAMENT_MESSAGES.notFound);
    const t = r.t;
    const isOrganizer = t.organizerId === viewer.sub;
    // Drafts and events in review are visible to their organizer and staff only.
    if (
      (t.status === 'draft' || t.status === 'pending_review') &&
      !isOrganizer &&
      !TournamentsService.isStaff(viewer)
    ) {
      throw new NotFoundException(TOURNAMENT_MESSAGES.notFound);
    }
    const entries = await db
      .select({
        e: schema.tournamentEntries,
        displayName: schema.users.displayName,
      })
      .from(schema.tournamentEntries)
      .innerJoin(schema.users, eq(schema.users.id, schema.tournamentEntries.userId))
      .where(eq(schema.tournamentEntries.tournamentId, id))
      .orderBy(asc(schema.tournamentEntries.seed), asc(schema.tournamentEntries.createdAt));
    const tms = await db
      .select({
        nodeKey: schema.tournamentMatches.nodeKey,
        matchId: schema.tournamentMatches.matchId,
        status: schema.matches.status,
        game: schema.tournamentMatches.game,
      })
      .from(schema.tournamentMatches)
      .innerJoin(schema.matches, eq(schema.matches.id, schema.tournamentMatches.matchId))
      .where(eq(schema.tournamentMatches.tournamentId, id))
      .orderBy(asc(schema.tournamentMatches.game));
    const userOf = new Map(entries.map((x) => [x.e.id, x.e.userId]));
    const state = t.bracket as BracketState | null;
    const mine = entries.find((x) => x.e.userId === viewer.sub && x.e.status !== 'withdrawn');

    let nextMatchId: string | null = null;
    if (mine && state) {
      const myNodes = new Set(
        state.nodes
          .filter((n) => n.status === 'ready' && (n.a === mine.e.id || n.b === mine.e.id))
          .map((n) => n.key),
      );
      const live = tms.find(
        (m) =>
          myNodes.has(m.nodeKey) && (ACTIVE_MATCH_STATES as readonly string[]).includes(m.status),
      );
      nextMatchId = live?.matchId ?? null;
    }

    return {
      ...this.toSummary(r),
      description: t.description,
      rules: t.rules,
      formatConfig: (t.formatConfig ?? {}) as FormatConfigInput,
      roundHours: t.roundHours,
      checkInMinutes: t.checkInMinutes,
      prizeTable: t.prizeTable as PrizeShare[],
      currentRound: t.currentRound,
      cancelReason: t.cancelReason,
      reviewNote: isOrganizer || TournamentsService.isStaff(viewer) ? t.reviewNote : null,
      attentionReason: TournamentsService.isStaff(viewer) ? t.attentionReason : null,
      settledAt: t.settledAt?.toISOString() ?? null,
      isOrganizer,
      me: mine
        ? {
            entryId: mine.e.id,
            status: mine.e.status,
            seed: mine.e.seed,
            finalPlace: mine.e.finalPlace,
            prizeMinor: mine.e.prizeMinor,
            nextMatchId,
          }
        : null,
      entries: entries
        .filter((x) => x.e.status !== 'withdrawn')
        .map((x) => ({
          entryId: x.e.id,
          userId: x.e.userId,
          displayName: x.displayName,
          status: x.e.status,
          seed: x.e.seed,
          finalPlace: x.e.finalPlace,
          prizeMinor: x.e.prizeMinor,
        })),
      bracket: state
        ? {
            totalRounds: state.totalRounds,
            nodes: state.nodes.map((n) => ({
              key: n.key,
              bracket: n.bracket,
              round: n.round,
              position: n.position,
              status: n.status,
              draw: n.draw,
              score: n.score,
              a: n.a ? (userOf.get(n.a) ?? null) : null,
              b: n.b ? (userOf.get(n.b) ?? null) : null,
              winner: n.winner ? (userOf.get(n.winner) ?? null) : null,
              matchIds: tms.filter((m) => m.nodeKey === n.key).map((m) => m.matchId),
            })),
          }
        : null,
      standings: state
        ? standings(state).map((s) => ({ ...s, entryId: userOf.get(s.entryId) ?? s.entryId }))
        : null,
    };
  }

  // ===================================================================== players

  async register(userId: string, id: string): Promise<{ entryId: string }> {
    await this.assertEnabled(userId);
    await assertCanPlay(userId);
    const t0 = await this.load(id);
    if (!canRegister(t0.status, new Date(), t0)) {
      throw new ConflictException(TOURNAMENT_MESSAGES.registrationClosed);
    }
    if (t0.entryFeeMinor > 0) {
      await this.assertEnabled(userId, FLAG_PAID_TOURNAMENTS, TOURNAMENT_MESSAGES.paidDisabled);
      // Stake caps, responsible-gaming limits, self-exclusion and the currency flag.
      await this.wallet.assertStake(userId, t0.entryFeeMinor, t0.currency);
    }
    const [profile] = await db
      .select({ id: schema.gameProfiles.id })
      .from(schema.gameProfiles)
      .where(and(eq(schema.gameProfiles.userId, userId), eq(schema.gameProfiles.gameId, t0.gameId)))
      .limit(1);
    if (!profile)
      throw new BadRequestException({
        code: 'no_game_profile',
        message: TOURNAMENT_MESSAGES.noProfile,
      });

    return db.transaction(async (tx) => {
      const t = await this.load(id, tx, true);
      const now = new Date();
      if (!canRegister(t.status, now, t))
        throw new ConflictException(TOURNAMENT_MESSAGES.registrationClosed);
      const [existing] = await tx
        .select()
        .from(schema.tournamentEntries)
        .where(
          and(
            eq(schema.tournamentEntries.tournamentId, id),
            eq(schema.tournamentEntries.userId, userId),
          ),
        );
      if (existing && existing.status !== 'withdrawn') {
        return { entryId: existing.id };
      }
      const [{ n }] = (await tx
        .select({ n: sql<number>`count(*)::int` })
        .from(schema.tournamentEntries)
        .where(
          and(
            eq(schema.tournamentEntries.tournamentId, id),
            inArray(schema.tournamentEntries.status, [...LIVE_ENTRY_STATES]),
          ),
        )) as [{ n: number }];
      if (n >= t.maxPlayers)
        throw new ConflictException({ code: 'tournament_full', message: TOURNAMENT_MESSAGES.full });

      const entryId = existing?.id ?? uuidv7();
      if (existing) {
        await tx
          .update(schema.tournamentEntries)
          .set({
            status: 'registered',
            gameProfileId: profile.id,
            withdrawnAt: null,
            checkedInAt: null,
            feeStatus: 'none',
            feeMinor: 0,
            feeHoldTxId: null,
            feeRefundTxId: null,
            updatedAt: now,
          })
          .where(eq(schema.tournamentEntries.id, entryId));
      } else {
        await tx.insert(schema.tournamentEntries).values({
          id: entryId,
          tournamentId: id,
          userId,
          gameProfileId: profile.id,
        });
      }
      if (t.entryFeeMinor > 0) {
        // Each registration attempt holds under its own key, so re-joining after a
        // withdrawal (which refunded the earlier hold) holds again.
        const attempt = now.getTime();
        const holdTx = await this.money.holdFee(
          tx,
          { id: entryId, userId },
          t.entryFeeMinor,
          t.currency,
          attempt,
        );
        await tx
          .update(schema.tournamentEntries)
          .set({
            feeStatus: 'held',
            feeMinor: t.entryFeeMinor,
            feeHoldTxId: holdTx,
            updatedAt: now,
          })
          .where(eq(schema.tournamentEntries.id, entryId));
      }
      await this.emit(tx, 'tournament.registered', id, {
        tournamentId: id,
        title: t.title,
        userId,
        entryFeeMinor: t.entryFeeMinor,
        currency: t.currency,
        startsAt: t.startsAt.toISOString(),
      });
      return { entryId };
    });
  }

  /** Leave before the start; any held entry fee is refunded. */
  async withdraw(userId: string, id: string): Promise<void> {
    await db.transaction(async (tx) => {
      const t = await this.load(id, tx, true);
      if (!['registration_open', 'check_in'].includes(t.status) || new Date() >= t.startsAt) {
        throw new ConflictException('You can only withdraw before the tournament starts.');
      }
      const [e] = await tx
        .select()
        .from(schema.tournamentEntries)
        .where(
          and(
            eq(schema.tournamentEntries.tournamentId, id),
            eq(schema.tournamentEntries.userId, userId),
          ),
        )
        .for('update');
      if (!e || e.status === 'withdrawn') return;
      await this.money.refundFee(tx, e, t.currency);
      await tx
        .update(schema.tournamentEntries)
        .set({ status: 'withdrawn', withdrawnAt: new Date(), updatedAt: new Date() })
        .where(eq(schema.tournamentEntries.id, e.id));
    });
  }

  async checkIn(userId: string, id: string): Promise<void> {
    const t = await this.load(id);
    if (t.scheduleMode !== 'fixed_start' || !t.checkInMinutes) {
      throw new ConflictException(TOURNAMENT_MESSAGES.checkInClosed);
    }
    if (
      !canCheckIn(t.status, new Date(), { startsAt: t.startsAt, checkInMinutes: t.checkInMinutes })
    ) {
      throw new ConflictException(TOURNAMENT_MESSAGES.checkInClosed);
    }
    const updated = await db
      .update(schema.tournamentEntries)
      .set({ status: 'checked_in', checkedInAt: new Date(), updatedAt: new Date() })
      .where(
        and(
          eq(schema.tournamentEntries.tournamentId, id),
          eq(schema.tournamentEntries.userId, userId),
          inArray(schema.tournamentEntries.status, [...LIVE_ENTRY_STATES]),
        ),
      )
      .returning({ id: schema.tournamentEntries.id });
    if (updated.length === 0) throw new NotFoundException(TOURNAMENT_MESSAGES.notRegistered);
  }

  // ===================================================================== organizer

  async startNow(user: AuthedUser, id: string): Promise<void> {
    const t = await this.load(id);
    this.assertOrganizer(user, t);
    if (new Date() < t.registrationClosesAt) {
      throw new ConflictException('Close registration (wait for its end time) before starting.');
    }
    await this.start(id, user.sub);
  }

  /**
   * Seed the bracket and create the first matches. Fixed-start events drop players who
   * did not check in (their fees are refunded). Too few players cancels the event.
   */
  async start(
    id: string,
    actorId: string | null = null,
  ): Promise<'started' | 'cancelled' | 'skipped'> {
    const outcome = await db.transaction(async (tx) => {
      const t = await this.load(id, tx, true);
      if (t.status !== 'registration_open' && t.status !== 'check_in') return 'skipped' as const;
      const now = new Date();
      const entries = await tx
        .select({ e: schema.tournamentEntries, rating: schema.gameProfiles.rating })
        .from(schema.tournamentEntries)
        .innerJoin(
          schema.gameProfiles,
          eq(schema.gameProfiles.id, schema.tournamentEntries.gameProfileId),
        )
        .where(
          and(
            eq(schema.tournamentEntries.tournamentId, id),
            inArray(schema.tournamentEntries.status, [...LIVE_ENTRY_STATES]),
          ),
        );
      const needsCheckIn = t.scheduleMode === 'fixed_start' && !!t.checkInMinutes;
      const playing = needsCheckIn ? entries.filter((x) => x.e.status === 'checked_in') : entries;
      for (const x of entries) {
        if (playing.includes(x)) continue;
        await this.money.refundFee(tx, x.e, t.currency);
        await tx
          .update(schema.tournamentEntries)
          .set({ status: 'withdrawn', withdrawnAt: now, updatedAt: now })
          .where(eq(schema.tournamentEntries.id, x.e.id));
      }
      if (playing.length < t.minPlayers) {
        await this.cancelIn(tx, t, actorId, 'Not enough players joined.');
        return 'cancelled' as const;
      }

      const cfg = (t.formatConfig ?? {}) as FormatConfigInput;
      const seeded =
        cfg.seeding === 'random'
          ? shuffle(playing)
          : [...playing].sort(
              (a, b) => b.rating - a.rating || a.e.createdAt.getTime() - b.e.createdAt.getTime(),
            );
      for (let i = 0; i < seeded.length; i++) {
        await tx
          .update(schema.tournamentEntries)
          .set({ seed: i + 1, updatedAt: now })
          .where(eq(schema.tournamentEntries.id, seeded[i]!.e.id));
      }
      const engineConfig: FormatConfig = {
        thirdPlaceMatch: cfg.thirdPlaceMatch,
        grandFinalReset: cfg.grandFinalReset,
        legs: cfg.legs,
        swissRounds: cfg.swissRounds,
        pointsWin: cfg.pointsWin,
        pointsDraw: cfg.pointsDraw,
      };
      const state = createBracket(
        t.format,
        seeded.map((x) => x.e.id),
        engineConfig,
      );
      const started: TournamentRow = {
        ...t,
        status: 'in_progress',
        bracket: state,
        currentRound: 1,
        startedAt: now,
      };
      await tx
        .update(schema.tournaments)
        .set({
          status: this.move(t, 'start'),
          bracket: state,
          currentRound: 1,
          startedAt: now,
          updatedAt: now,
          version: sql`${schema.tournaments.version} + 1`,
        })
        .where(eq(schema.tournaments.id, id));
      await this.audit(tx, actorId, 'tournament.started', id, { players: seeded.length });
      await this.emit(tx, 'tournament.started', id, {
        tournamentId: id,
        title: t.title,
        participants: seeded.map((x) => x.e.userId),
      });
      await this.afterBracketChange(tx, started, state, now);
      return 'started' as const;
    });
    return outcome;
  }

  async cancel(user: AuthedUser, id: string, reason: string): Promise<void> {
    await db.transaction(async (tx) => {
      const t = await this.load(id, tx, true);
      this.assertOrganizer(user, t);
      if (isFinished(t.status)) throw new ConflictException(TOURNAMENT_MESSAGES.finished);
      await this.cancelIn(tx, t, user.sub, reason);
    });
  }

  /** Cancel: refund every held fee and void the matches still being played. */
  private async cancelIn(tx: Tx, t: TournamentRow, actorId: string | null, reason: string) {
    const to = this.move(t, 'cancel');
    const now = new Date();
    const entries = await tx
      .select()
      .from(schema.tournamentEntries)
      .where(eq(schema.tournamentEntries.tournamentId, t.id));
    for (const e of entries) await this.money.refundFee(tx, e, t.currency);

    const live = await tx
      .select({
        matchId: schema.tournamentMatches.matchId,
        challengeId: schema.matches.challengeId,
      })
      .from(schema.tournamentMatches)
      .innerJoin(schema.matches, eq(schema.matches.id, schema.tournamentMatches.matchId))
      .where(
        and(
          eq(schema.tournamentMatches.tournamentId, t.id),
          inArray(schema.matches.status, [...ACTIVE_MATCH_STATES, 'disputed']),
        ),
      );
    await this.voidMatches(tx, live, now, 'tournament_cancelled');

    await tx
      .update(schema.tournaments)
      .set({
        status: to,
        cancelledAt: now,
        cancelReason: reason,
        updatedAt: now,
        version: sql`${schema.tournaments.version} + 1`,
      })
      .where(eq(schema.tournaments.id, t.id));
    await this.audit(tx, actorId, 'tournament.cancelled', t.id, { reason });
    await this.emit(tx, 'tournament.cancelled', t.id, {
      tournamentId: t.id,
      title: t.title,
      reason,
      participants: entries.filter((e) => e.status !== 'withdrawn').map((e) => e.userId),
      refunded: t.entryFeeMinor > 0,
    });
  }

  /** Void tournament matches without a result (marked applied so the consumer skips them). */
  private async voidMatches(
    tx: Tx,
    rows: { matchId: string; challengeId: string }[],
    now: Date,
    reason: string,
  ) {
    if (rows.length === 0) return;
    const ids = rows.map((r) => r.matchId);
    await tx
      .update(schema.tournamentMatches)
      .set({ appliedAt: now })
      .where(inArray(schema.tournamentMatches.matchId, ids));
    await tx
      .update(schema.matches)
      .set({
        status: 'voided',
        voidedAt: now,
        decidedVia: reason,
        updatedAt: now,
        version: sql`${schema.matches.version} + 1`,
      })
      .where(inArray(schema.matches.id, ids));
    // The backing challenges stay 'accepted', as 1v1 challenges do once their match ends.
  }

  /**
   * Remove a player. Before the start this is a withdrawal with a refund. During play their
   * opponents win the open nodes; a disqualified player's fee stays in the prize pool.
   */
  async disqualify(user: AuthedUser, id: string, userId: string, reason: string): Promise<void> {
    await db.transaction(async (tx) => {
      const t = await this.load(id, tx, true);
      this.assertOrganizer(user, t);
      if (isFinished(t.status)) throw new ConflictException(TOURNAMENT_MESSAGES.finished);
      const [e] = await tx
        .select()
        .from(schema.tournamentEntries)
        .where(
          and(
            eq(schema.tournamentEntries.tournamentId, id),
            eq(schema.tournamentEntries.userId, userId),
          ),
        )
        .for('update');
      if (!e || e.status === 'withdrawn' || e.status === 'disqualified') {
        throw new NotFoundException(TOURNAMENT_MESSAGES.notRegistered);
      }
      const now = new Date();
      if (t.status !== 'in_progress') {
        await this.money.refundFee(tx, e, t.currency);
      }
      await tx
        .update(schema.tournamentEntries)
        .set({
          status: t.status === 'in_progress' ? 'disqualified' : 'withdrawn',
          withdrawnAt: now,
          updatedAt: now,
        })
        .where(eq(schema.tournamentEntries.id, e.id));
      await this.audit(tx, user.sub, 'tournament.disqualified', id, { userId, reason });

      if (t.status === 'in_progress' && t.bracket) {
        let state = t.bracket as BracketState;
        // Hand every open node of theirs to the opponent, until none are left (in
        // double elimination they may drop into another node).
        for (let guard = 0; guard < 64; guard++) {
          const node = readyNodes(state).find((n) => n.a === e.id || n.b === e.id);
          if (!node) break;
          const live = await tx
            .select({
              matchId: schema.tournamentMatches.matchId,
              challengeId: schema.matches.challengeId,
            })
            .from(schema.tournamentMatches)
            .innerJoin(schema.matches, eq(schema.matches.id, schema.tournamentMatches.matchId))
            .where(
              and(
                eq(schema.tournamentMatches.tournamentId, id),
                eq(schema.tournamentMatches.nodeKey, node.key),
                isNull(schema.tournamentMatches.appliedAt),
              ),
            );
          await this.voidMatches(tx, live, now, 'disqualified');
          const opponent = node.a === e.id ? node.b! : node.a!;
          state = decide(state, node.key, { kind: 'win', winner: opponent });
        }
        await this.saveBracket(tx, t, state, now);
      }
    });
  }

  // ===================================================================== bracket ↔ matches

  /** Outbox consumer: a tournament match finished (or was voided / ruled on). */
  async handle(event: OutboxEvent): Promise<void> {
    const p = event.payload as {
      matchId?: string;
      winnerUserId?: string | null;
      draw?: boolean;
      void?: boolean;
      final?: boolean;
    };
    if (!p.matchId) return;
    const [tm] = await db
      .select()
      .from(schema.tournamentMatches)
      .where(eq(schema.tournamentMatches.matchId, p.matchId));
    if (!tm) return; // a 1v1 challenge match

    let result: GameResult;
    if (event.type === 'match.voided' || p.void) result = { kind: 'void' };
    else if (p.draw || !p.winnerUserId) result = { kind: 'draw' };
    else result = { kind: 'win', winnerUserId: p.winnerUserId };

    if (event.type === 'dispute.appeal_ruled' && tm.appliedAt) {
      // The bracket already moved on with the first ruling. If the appeal changed the
      // outcome, staff have to sort it out by hand.
      await this.flagIfOverturned(tm, result);
      return;
    }
    await db.transaction(async (tx) => {
      const t = await this.load(tm.tournamentId, tx, true);
      if (t.status !== 'in_progress' || !t.bracket) return;
      const [locked] = await tx
        .select()
        .from(schema.tournamentMatches)
        .where(eq(schema.tournamentMatches.id, tm.id))
        .for('update');
      if (!locked || locked.appliedAt) return; // redelivery
      await this.applyGame(tx, t, locked, result, new Date());
    });
  }

  private async flagIfOverturned(
    tm: typeof schema.tournamentMatches.$inferSelect,
    result: GameResult,
  ): Promise<void> {
    const [t] = await db
      .select()
      .from(schema.tournaments)
      .where(eq(schema.tournaments.id, tm.tournamentId));
    const state = t?.bracket as BracketState | null;
    const node = state?.nodes.find((n) => n.key === tm.nodeKey);
    if (!t || !node) return;
    const [winnerEntry] =
      result.kind === 'win'
        ? await db
            .select({ id: schema.tournamentEntries.id })
            .from(schema.tournamentEntries)
            .where(
              and(
                eq(schema.tournamentEntries.tournamentId, t.id),
                eq(schema.tournamentEntries.userId, result.winnerUserId),
              ),
            )
        : [];
    const same =
      (result.kind === 'win' && node.winner === winnerEntry?.id) ||
      (result.kind === 'draw' && node.draw) ||
      (result.kind === 'void' && node.status === 'void');
    if (same) return;
    const reason = `Appeal changed the result of ${tm.nodeKey} (game ${tm.game}) after the bracket advanced.`;
    await db.transaction(async (tx) => {
      await tx
        .update(schema.tournaments)
        .set({ attentionReason: reason, updatedAt: new Date() })
        .where(eq(schema.tournaments.id, t.id));
      await this.emit(tx, 'tournament.attention', t.id, {
        tournamentId: t.id,
        title: t.title,
        reason,
      });
    });
    this.logger.warn(`tournament ${t.id}: ${reason}`);
  }

  /** Apply one game's result to its node (series and replays included). */
  private async applyGame(
    tx: Tx,
    t: TournamentRow,
    tm: typeof schema.tournamentMatches.$inferSelect,
    result: GameResult,
    now: Date,
  ) {
    await tx
      .update(schema.tournamentMatches)
      .set({ appliedAt: now })
      .where(eq(schema.tournamentMatches.id, tm.id));
    let state = t.bracket as BracketState;
    const node = state.nodes.find((n) => n.key === tm.nodeKey);
    if (!node || node.status !== 'ready') {
      // Node already decided (e.g. a disqualification); nothing to do.
      return;
    }
    const cfg = (t.formatConfig ?? {}) as FormatConfigInput;
    const bestOf = cfg.bestOf ?? 1;

    if (result.kind === 'forfeit_both') {
      state = decide(state, node.key, { kind: 'forfeit_both' });
      await this.saveBracket(tx, t, state, now);
      return;
    }
    if (result.kind === 'void') {
      // A voided game is replayed.
      await this.afterBracketChange(tx, t, state, now);
      return;
    }
    if (result.kind === 'draw') {
      if (allowsDraw(t.format) && bestOf === 1) {
        const score = await this.scoreOf(tx, tm.matchId, node, await this.entryIdsByUser(tx, t.id));
        state = decide(state, node.key, { kind: 'draw', score: score ?? undefined });
        await this.saveBracket(tx, t, state, now);
      } else {
        // Elimination needs a winner: replay.
        await this.afterBracketChange(tx, t, state, now);
      }
      return;
    }

    const entryOfUser = await this.entryIdsByUser(tx, t.id);
    const winnerEntry = entryOfUser.get(result.winnerUserId);
    if (!winnerEntry || (winnerEntry !== node.a && winnerEntry !== node.b)) {
      this.logger.error(
        `tournament ${t.id}: winner ${result.winnerUserId} not in node ${node.key}`,
      );
      return;
    }
    if (bestOf === 1) {
      const score = await this.scoreOf(tx, tm.matchId, node, entryOfUser);
      state = decide(state, node.key, {
        kind: 'win',
        winner: winnerEntry,
        score: score ?? undefined,
      });
      await this.saveBracket(tx, t, state, now);
      return;
    }
    // Best-of series: count this node's decided games.
    const wins = await this.seriesWins(tx, t.id, node, entryOfUser);
    const need = winsNeeded(bestOf);
    if (wins.a >= need || wins.b >= need) {
      state = decide(state, node.key, {
        kind: 'win',
        winner: wins.a >= need ? node.a! : node.b!,
        score: { a: wins.a, b: wins.b },
      });
      await this.saveBracket(tx, t, state, now);
    } else {
      await this.afterBracketChange(tx, t, state, now);
    }
  }

  private async seriesWins(
    tx: Tx,
    tournamentId: string,
    node: BracketNode,
    entryOfUser: Map<string, string>,
  ): Promise<{ a: number; b: number }> {
    const games = await tx
      .select({
        winnerSide: schema.matches.winnerSide,
        status: schema.matches.status,
        matchId: schema.matches.id,
      })
      .from(schema.tournamentMatches)
      .innerJoin(schema.matches, eq(schema.matches.id, schema.tournamentMatches.matchId))
      .where(
        and(
          eq(schema.tournamentMatches.tournamentId, tournamentId),
          eq(schema.tournamentMatches.nodeKey, node.key),
          isNotNull(schema.tournamentMatches.appliedAt),
        ),
      );
    const wins = { a: 0, b: 0 };
    for (const g of games) {
      if (g.winnerSide === null || !['confirmed', 'forfeited', 'resolved'].includes(g.status))
        continue;
      const [side] = await tx
        .select({ userId: schema.matchSides.userId })
        .from(schema.matchSides)
        .where(
          and(eq(schema.matchSides.matchId, g.matchId), eq(schema.matchSides.side, g.winnerSide)),
        );
      const entry = side ? entryOfUser.get(side.userId) : undefined;
      if (entry === node.a) wins.a += 1;
      else if (entry === node.b) wins.b += 1;
    }
    return wins;
  }

  /** Score of a single game from the node's point of view, from the first result submitted. */
  private async scoreOf(
    tx: Tx,
    matchId: string,
    node: BracketNode,
    entryOfUser: Map<string, string>,
  ): Promise<NodeScore | null> {
    const [sub] = await tx
      .select({ score: schema.resultSubmissions.score, userId: schema.matchSides.userId })
      .from(schema.resultSubmissions)
      .innerJoin(schema.matchSides, eq(schema.matchSides.id, schema.resultSubmissions.matchSideId))
      .where(
        and(
          eq(schema.resultSubmissions.matchId, matchId),
          eq(schema.resultSubmissions.kind, 'result'),
        ),
      )
      .orderBy(asc(schema.resultSubmissions.submittedAt))
      .limit(1);
    const score = sub?.score as { self?: unknown; opponent?: unknown } | undefined;
    if (!sub || typeof score?.self !== 'number' || typeof score.opponent !== 'number') return null;
    return entryOfUser.get(sub.userId) === node.a
      ? { a: score.self, b: score.opponent }
      : { a: score.opponent, b: score.self };
  }

  private async entryIdsByUser(tx: Tx, tournamentId: string): Promise<Map<string, string>> {
    const rows = await tx
      .select({ id: schema.tournamentEntries.id, userId: schema.tournamentEntries.userId })
      .from(schema.tournamentEntries)
      .where(eq(schema.tournamentEntries.tournamentId, tournamentId));
    return new Map(rows.map((r) => [r.userId, r.id]));
  }

  /** Persist a new bracket state, then create matches, mark eliminations and finish. */
  private async saveBracket(tx: Tx, t: TournamentRow, state: BracketState, now: Date) {
    const round = currentRoundOf(state);
    await tx
      .update(schema.tournaments)
      .set({
        bracket: state,
        currentRound: round,
        updatedAt: now,
        version: sql`${schema.tournaments.version} + 1`,
      })
      .where(eq(schema.tournaments.id, t.id));
    await this.afterBracketChange(tx, { ...t, bracket: state, currentRound: round }, state, now);
  }

  private async afterBracketChange(tx: Tx, t: TournamentRow, state: BracketState, now: Date) {
    await this.markEliminated(tx, t, state, now);
    if (isComplete(state)) {
      await this.complete(tx, t, state, now);
      return;
    }
    await this.createReadyMatches(tx, t, state, now);
  }

  /** Elimination formats: players with no node left to play are out. */
  private async markEliminated(tx: Tx, t: TournamentRow, state: BracketState, now: Date) {
    if (t.format !== 'single_elim' && t.format !== 'double_elim') return;
    const out = new Set<string>();
    for (const n of state.nodes) {
      if (n.status === 'done' && n.loser && !n.nextLose) {
        const resetFollows =
          n.key === 'GF-1' && state.nodes.some((x) => x.key === 'GF-2' && x.status === 'ready');
        if (!resetFollows) out.add(n.loser);
      }
      if (n.status === 'void') for (const e of [n.a, n.b]) if (e) out.add(e);
    }
    if (out.size === 0) return;
    const newly = await tx
      .update(schema.tournamentEntries)
      .set({ status: 'eliminated', updatedAt: now })
      .where(
        and(
          inArray(schema.tournamentEntries.id, [...out]),
          inArray(schema.tournamentEntries.status, [...LIVE_ENTRY_STATES]),
        ),
      )
      .returning({ userId: schema.tournamentEntries.userId });
    for (const e of newly) {
      await this.emit(tx, 'tournament.eliminated', t.id, {
        tournamentId: t.id,
        title: t.title,
        userId: e.userId,
      });
    }
  }

  /**
   * Make sure every node that is ready to play has a live match. Round robin plays one
   * round at a time; elimination and Swiss create a match as soon as both players are known.
   * Best-of series and replays get the next game here too.
   */
  private async createReadyMatches(tx: Tx, t: TournamentRow, state: BracketState, now: Date) {
    let ready = readyNodes(state);
    if (t.format === 'round_robin' && ready.length > 0) {
      const round = Math.min(...ready.map((n) => n.round));
      ready = ready.filter((n) => n.round === round);
    }
    if (ready.length === 0) return;
    const existing = await tx
      .select({
        nodeKey: schema.tournamentMatches.nodeKey,
        game: schema.tournamentMatches.game,
        appliedAt: schema.tournamentMatches.appliedAt,
      })
      .from(schema.tournamentMatches)
      .where(
        and(
          eq(schema.tournamentMatches.tournamentId, t.id),
          inArray(
            schema.tournamentMatches.nodeKey,
            ready.map((n) => n.key),
          ),
        ),
      );
    const entries = await tx
      .select({
        id: schema.tournamentEntries.id,
        userId: schema.tournamentEntries.userId,
        gameProfileId: schema.tournamentEntries.gameProfileId,
      })
      .from(schema.tournamentEntries)
      .where(eq(schema.tournamentEntries.tournamentId, t.id));
    const byId = new Map(entries.map((e) => [e.id, e]));
    for (const node of ready) {
      const games = existing.filter((g) => g.nodeKey === node.key);
      if (games.some((g) => !g.appliedAt)) continue; // a game is still being played
      const game = games.reduce((m, g) => Math.max(m, g.game), 0) + 1;
      await this.createNodeMatch(tx, t, node, game, byId.get(node.a!)!, byId.get(node.b!)!, now);
    }
  }

  /**
   * One real match for a node. Its hidden backing challenge (competition_id set, stake 0,
   * already accepted) lets the match room, results, disputes and ratings work unchanged.
   */
  private async createNodeMatch(
    tx: Tx,
    t: TournamentRow,
    node: BracketNode,
    game: number,
    a: { userId: string; gameProfileId: string },
    b: { userId: string; gameProfileId: string },
    now: Date,
  ) {
    const timing = matchTiming(
      { scheduleMode: t.scheduleMode, startsAt: t.startsAt, roundHours: t.roundHours ?? 24 },
      now,
    );
    const challengeId = uuidv7();
    const matchId = uuidv7();
    await tx.insert(schema.challenges).values({
      id: challengeId,
      gameId: t.gameId,
      formatId: t.formatId,
      posterId: a.userId,
      targetPlayerId: b.userId,
      status: 'accepted',
      rules: t.rules,
      startsAt: timing.startsAt,
      endsAt: timing.resultDeadline,
      acceptanceDeadline: now,
      stakeAmountMinor: 0,
      currency: t.currency,
      feeScheduleVersion: t.feeScheduleVersion,
      acceptedById: b.userId,
      acceptedAt: now,
      competitionId: t.id,
      createdAt: now,
      updatedAt: now,
    });
    await tx.insert(schema.matches).values({
      id: matchId,
      challengeId,
      status: 'accepted',
      version: 1,
      acceptedAt: now,
      scheduledStartAt: timing.startsAt,
      resultDeadline: timing.resultDeadline,
      competitionId: t.id,
      createdAt: now,
      updatedAt: now,
    });
    await tx.insert(schema.matchSides).values([
      {
        id: uuidv7(),
        matchId,
        userId: a.userId,
        gameProfileId: a.gameProfileId,
        side: 0,
        isPoster: true,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: uuidv7(),
        matchId,
        userId: b.userId,
        gameProfileId: b.gameProfileId,
        side: 1,
        isAcceptor: true,
        createdAt: now,
        updatedAt: now,
      },
    ]);
    await tx.insert(schema.matchParticipants).values([
      { id: uuidv7(), matchId, userId: a.userId, gameProfileId: a.gameProfileId, createdAt: now },
      { id: uuidv7(), matchId, userId: b.userId, gameProfileId: b.gameProfileId, createdAt: now },
    ]);
    await tx.insert(schema.tournamentMatches).values({
      id: uuidv7(),
      tournamentId: t.id,
      nodeKey: node.key,
      game,
      round: node.round,
      matchId,
      createdAt: now,
    });
    await tx.insert(schema.outboxEvents).values([
      {
        id: uuidv7(),
        type: 'match.created',
        subjectId: matchId,
        payload: { matchId, challengeId, participants: [a.userId, b.userId], tournamentId: t.id },
      },
      {
        id: uuidv7(),
        type: 'tournament.match_ready',
        subjectId: t.id,
        payload: {
          tournamentId: t.id,
          title: t.title,
          matchId,
          nodeKey: node.key,
          round: node.round,
          game,
          participants: [a.userId, b.userId],
          startsAt: timing.startsAt.toISOString(),
          resultDeadline: timing.resultDeadline.toISOString(),
        },
      },
    ]);
  }

  /** The bracket is finished: record final places, then try to pay out. */
  private async complete(tx: Tx, t: TournamentRow, state: BracketState, now: Date) {
    const table = standings(state);
    for (const s of table) {
      await tx
        .update(schema.tournamentEntries)
        .set({ finalPlace: s.place, updatedAt: now })
        .where(eq(schema.tournamentEntries.id, s.entryId));
    }
    await tx
      .update(schema.tournamentEntries)
      .set({ status: 'finished', updatedAt: now })
      .where(
        and(
          eq(schema.tournamentEntries.tournamentId, t.id),
          inArray(schema.tournamentEntries.status, [...LIVE_ENTRY_STATES, 'eliminated']),
        ),
      );
    await tx
      .update(schema.tournaments)
      .set({
        status: this.move({ ...t, status: 'in_progress' }, 'complete'),
        completedAt: now,
        updatedAt: now,
      })
      .where(eq(schema.tournaments.id, t.id));
    const userOf = await tx
      .select({ id: schema.tournamentEntries.id, userId: schema.tournamentEntries.userId })
      .from(schema.tournamentEntries)
      .where(eq(schema.tournamentEntries.tournamentId, t.id));
    const u = new Map(userOf.map((r) => [r.id, r.userId]));
    await this.emit(tx, 'tournament.completed', t.id, {
      tournamentId: t.id,
      title: t.title,
      podium: table
        .filter((s) => s.place <= 3)
        .map((s) => ({ userId: u.get(s.entryId), place: s.place })),
      participants: table.map((s) => u.get(s.entryId)),
    });
    await this.audit(tx, null, 'tournament.completed', t.id, { players: table.length });
  }

  // ===================================================================== jobs

  /** Open check-in, start events whose start time has come. Returns how many changed. */
  async runSchedule(now = new Date()): Promise<number> {
    let changed = 0;
    const checkIns = await db
      .select({
        id: schema.tournaments.id,
        startsAt: schema.tournaments.startsAt,
        mins: schema.tournaments.checkInMinutes,
      })
      .from(schema.tournaments)
      .where(
        and(
          eq(schema.tournaments.status, 'registration_open'),
          eq(schema.tournaments.scheduleMode, 'fixed_start'),
          isNotNull(schema.tournaments.checkInMinutes),
        ),
      );
    for (const c of checkIns) {
      if (now.getTime() < c.startsAt.getTime() - (c.mins ?? 0) * 60_000) continue;
      const moved = await db
        .update(schema.tournaments)
        .set({
          status: 'check_in',
          updatedAt: now,
          version: sql`${schema.tournaments.version} + 1`,
        })
        .where(
          and(eq(schema.tournaments.id, c.id), eq(schema.tournaments.status, 'registration_open')),
        )
        .returning({ id: schema.tournaments.id, title: schema.tournaments.title });
      if (moved[0]) {
        changed += 1;
        const players = await db
          .select({ userId: schema.tournamentEntries.userId })
          .from(schema.tournamentEntries)
          .where(
            and(
              eq(schema.tournamentEntries.tournamentId, c.id),
              eq(schema.tournamentEntries.status, 'registered'),
            ),
          );
        await db.transaction((tx) =>
          this.emit(tx, 'tournament.check_in_open', c.id, {
            tournamentId: c.id,
            title: moved[0]!.title,
            participants: players.map((p) => p.userId),
            startsAt: c.startsAt.toISOString(),
          }),
        );
      }
    }
    const due = await db
      .select({ id: schema.tournaments.id })
      .from(schema.tournaments)
      .where(
        and(
          inArray(schema.tournaments.status, ['registration_open', 'check_in']),
          lte(schema.tournaments.startsAt, now),
        ),
      );
    for (const d of due) {
      try {
        if ((await this.start(d.id)) !== 'skipped') changed += 1;
      } catch (error) {
        this.logger.error(`tournament ${d.id} failed to start: ${(error as Error).message}`);
      }
    }
    return changed;
  }

  /**
   * Matches nobody reported a result for by their deadline: both players forfeit. (A match
   * with one result waits for the normal confirmation window, then resolves as usual.)
   */
  async expireDueMatches(now = new Date()): Promise<number> {
    const due = await db
      .select({ tm: schema.tournamentMatches })
      .from(schema.tournamentMatches)
      .innerJoin(schema.matches, eq(schema.matches.id, schema.tournamentMatches.matchId))
      .where(
        and(
          isNull(schema.tournamentMatches.appliedAt),
          inArray(schema.matches.status, ['accepted', 'in_progress', 'awaiting_result']),
          lte(schema.matches.resultDeadline, now),
        ),
      )
      .limit(200);
    let n = 0;
    for (const { tm } of due) {
      try {
        const done = await db.transaction(async (tx) => {
          const t = await this.load(tm.tournamentId, tx, true);
          if (t.status !== 'in_progress') return false;
          const [m] = await tx
            .select()
            .from(schema.matches)
            .where(eq(schema.matches.id, tm.matchId))
            .for('update');
          if (!m || !['accepted', 'in_progress', 'awaiting_result'].includes(m.status))
            return false;
          const subs = await tx
            .select({ id: schema.resultSubmissions.id })
            .from(schema.resultSubmissions)
            .where(eq(schema.resultSubmissions.matchId, m.id))
            .limit(1);
          if (subs.length > 0) return false;
          // The state guard only expires from accepted or awaiting_result.
          if (m.status === 'in_progress') {
            await tx
              .update(schema.matches)
              .set({ status: 'awaiting_result', updatedAt: now })
              .where(eq(schema.matches.id, m.id));
          }
          await tx
            .update(schema.matches)
            .set({
              status: 'expired',
              expiredAt: now,
              decidedVia: 'tournament_deadline',
              updatedAt: now,
              version: sql`${schema.matches.version} + 1`,
            })
            .where(eq(schema.matches.id, m.id));
          const [fresh] = await tx
            .select()
            .from(schema.tournamentMatches)
            .where(eq(schema.tournamentMatches.id, tm.id))
            .for('update');
          if (!fresh || fresh.appliedAt) return false;
          await this.applyGame(tx, t, fresh, { kind: 'forfeit_both' }, now);
          return true;
        });
        if (done) n += 1;
      } catch (error) {
        this.logger.error(
          `tournament match ${tm.matchId} expiry failed: ${(error as Error).message}`,
        );
      }
    }
    return n;
  }

  /** Completed events waiting to pay out (they wait while a dispute is live). */
  async settleDue(): Promise<number> {
    const due = await db
      .select({ id: schema.tournaments.id })
      .from(schema.tournaments)
      .where(and(eq(schema.tournaments.status, 'completed'), isNull(schema.tournaments.settledAt)))
      .limit(50);
    let n = 0;
    for (const d of due) {
      try {
        if (await this.money.settle(d.id)) n += 1;
      } catch (error) {
        this.logger.error(`tournament ${d.id} settlement failed: ${(error as Error).message}`);
      }
    }
    return n;
  }

  // ===================================================================== admin

  async adminList(status: string) {
    const t = schema.tournaments;
    const where =
      status === 'attention'
        ? isNotNull(t.attentionReason)
        : eq(t.status, status as TournamentStatus);
    const rows = await this.summaryQuery().where(where).orderBy(desc(t.updatedAt)).limit(100);
    return {
      items: rows.map((r) => ({
        ...this.toSummary(r),
        attentionReason: r.t.attentionReason,
        reviewNote: r.t.reviewNote,
      })),
    };
  }

  async clearAttention(staff: AuthedUser, id: string): Promise<void> {
    await db.transaction(async (tx) => {
      await this.load(id, tx, true);
      await tx
        .update(schema.tournaments)
        .set({ attentionReason: null, updatedAt: new Date() })
        .where(eq(schema.tournaments.id, id));
      await this.audit(tx, staff.sub, 'tournament.attention_cleared', id, {});
    });
  }
}

type GameResult =
  | { kind: 'win'; winnerUserId: string }
  | { kind: 'draw' }
  | { kind: 'void' }
  | { kind: 'forfeit_both' };

function currentRoundOf(state: BracketState): number {
  const open = state.nodes.filter((n) => n.status === 'ready' || n.status === 'waiting');
  if (open.length === 0) return state.totalRounds;
  return Math.min(...open.map((n) => n.round));
}

function shuffle<T>(items: T[]): T[] {
  const a = [...items];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j]!, a[i]!];
  }
  return a;
}

export type { EntryRow };
