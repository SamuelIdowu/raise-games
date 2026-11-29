import {
  ConflictException,
  Injectable,
  Logger,
  UnprocessableEntityException,
} from '@nestjs/common';
import { and, eq, inArray, lte, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { db, schema } from '../db/client';
import type { Tx } from '../db/tx';
import { holdLegs, payoutLegs, refundLegs, type Leg } from '../ledger/ledger.math';
import { LedgerService } from '../ledger/ledger.service';
import { ACTIVE_DISPUTE_STATUSES } from '../wallet/payouts.service';
import { DEFAULT_PAYOUT_HOLD_HOURS } from '../wallet/wallet.service';
import { INSUFFICIENT_BALANCE } from '../wallet/wallet-errors';
import type { Standing } from './engines';
import { potAndFee, splitPrizes, type PrizeShare } from './tournaments.rules';

type EntryRow = typeof schema.tournamentEntries.$inferSelect;

/**
 * Stage 3 entry fees and prizes, on the Stage 2 ledger.
 *
 * - Register: the fee moves available → held (`tfee-hold:<entry>:<attempt>`).
 * - Withdraw / cancel / no check-in: held → available (`tfee-refund:<hold tx>`).
 * - Settle (event complete, no live disputes): every held fee leaves held; the platform fee
 *   goes to `platform_fee` and the rest to the winners' `user_pending`
 *   (`tournament-settle:<id>`), split by the prize table over final places.
 * - Payout: after the fee rule's `payoutHoldHours`, pending → available
 *   (`tournament-payout:<entry>`), the same dispute window as challenge winnings.
 *
 * Every posting is idempotent on its key, so retries and redelivered events are safe.
 */
@Injectable()
export class TournamentMoneyService {
  private readonly logger = new Logger(TournamentMoneyService.name);

  constructor(private readonly ledger: LedgerService) {}

  /** Hold a player's entry fee in the caller's transaction. Returns the hold transaction id. */
  async holdFee(
    tx: Tx,
    entry: { id: string; userId: string },
    amountMinor: number,
    currency: string,
    attempt: number,
  ): Promise<string> {
    try {
      const posted = await this.ledger.post(
        {
          idempotencyKey: `tfee-hold:${entry.id}:${attempt}`,
          kind: 'hold',
          currency,
          legs: holdLegs(entry.userId, amountMinor),
          reference: { type: 'tournament_entry', id: entry.id },
        },
        tx,
      );
      return posted.id;
    } catch (error) {
      if (error instanceof UnprocessableEntityException && /insufficient/i.test(error.message)) {
        throw new ConflictException({
          code: INSUFFICIENT_BALANCE,
          message: 'Your wallet balance does not cover the entry fee.',
        });
      }
      throw error;
    }
  }

  /** Give a held entry fee back, in the caller's transaction. No-op when nothing is held. */
  async refundFee(tx: Tx, entry: EntryRow, currency: string): Promise<void> {
    if (entry.feeStatus !== 'held' || !entry.feeHoldTxId || entry.feeMinor <= 0) return;
    const posted = await this.ledger.post(
      {
        idempotencyKey: `tfee-refund:${entry.feeHoldTxId}`,
        kind: 'refund',
        currency,
        legs: refundLegs([{ userId: entry.userId, amountMinor: entry.feeMinor }]),
        reference: { type: 'tournament_entry', id: entry.id },
      },
      tx,
    );
    await tx
      .update(schema.tournamentEntries)
      .set({ feeStatus: 'refunded', feeRefundTxId: posted.id, updatedAt: new Date() })
      .where(eq(schema.tournamentEntries.id, entry.id));
  }

  /** True while any match of the tournament has a dispute that is not finished. */
  async hasLiveDisputes(conn: Tx | typeof db, tournamentId: string): Promise<boolean> {
    const rows = await conn
      .select({ id: schema.disputes.id })
      .from(schema.disputes)
      .innerJoin(
        schema.tournamentMatches,
        eq(schema.tournamentMatches.matchId, schema.disputes.matchId),
      )
      .where(
        and(
          eq(schema.tournamentMatches.tournamentId, tournamentId),
          inArray(schema.disputes.status, [...ACTIVE_DISPUTE_STATUSES]),
        ),
      )
      .limit(1);
    return rows.length > 0;
  }

  /**
   * Pay the prize pool out to the winners' pending balances. Runs once the tournament is
   * complete and has no live disputes; a no-op when already settled. Returns the awards.
   */
  async settle(tournamentId: string): Promise<{ userId: string; amountMinor: number }[] | null> {
    return db.transaction(async (tx) => {
      const [t] = await tx
        .select()
        .from(schema.tournaments)
        .where(eq(schema.tournaments.id, tournamentId))
        .for('update');
      if (!t || t.status !== 'completed' || t.settledAt) return null;
      if (await this.hasLiveDisputes(tx, tournamentId)) return null;

      const entries = await tx
        .select()
        .from(schema.tournamentEntries)
        .where(eq(schema.tournamentEntries.tournamentId, tournamentId));
      const held = entries.filter((e) => e.feeStatus === 'held' && e.feeMinor > 0);
      const now = new Date();

      if (held.length === 0) {
        // Free event (or every fee already refunded): nothing to move.
        await tx
          .update(schema.tournaments)
          .set({ settledAt: now, updatedAt: now, version: sql`${schema.tournaments.version} + 1` })
          .where(eq(schema.tournaments.id, tournamentId));
        return [];
      }

      const terms = await this.feeTerms(tx, t.feeScheduleVersion, t.currency);
      const pot = held.reduce((s, e) => s + e.feeMinor, 0);
      const { fee, pool } = potAndFee(pot, 1, terms.feeBps);
      // Disqualified players keep no place; their share rolls to the others.
      const standings: Standing[] = entries
        .filter((e) => e.finalPlace !== null && e.status !== 'disqualified')
        .map((e) => ({
          entryId: e.id,
          place: e.finalPlace!,
          wins: 0,
          losses: 0,
          draws: 0,
          scoreDiff: 0,
        }));
      const awards = splitPrizes(pool, t.prizeTable as PrizeShare[], standings);
      const paid = awards.reduce((s, a) => s + a.amountMinor, 0);
      const userOf = new Map(entries.map((e) => [e.id, e.userId]));

      const legs: Leg[] = [
        ...held.map((e) => ({
          account: { type: 'user_held' as const, owner: e.userId },
          amountMinor: -e.feeMinor,
        })),
        ...awards.map((a) => ({
          account: { type: 'user_pending' as const, owner: userOf.get(a.entryId)! },
          amountMinor: a.amountMinor,
        })),
        // Anything not awarded (no eligible winner) stays with the platform with the fee.
        { account: { type: 'platform_fee' as const }, amountMinor: fee + (pool - paid) },
      ];
      const posted = await this.ledger.post(
        {
          idempotencyKey: `tournament-settle:${tournamentId}`,
          kind: 'release',
          currency: t.currency,
          legs,
          reference: { type: 'tournament', id: tournamentId },
        },
        tx,
      );

      const releaseAfter = new Date(now.getTime() + terms.payoutHoldHours * 3_600_000);
      await tx
        .update(schema.tournamentEntries)
        .set({ feeStatus: 'settled', updatedAt: now })
        .where(
          and(
            eq(schema.tournamentEntries.tournamentId, tournamentId),
            eq(schema.tournamentEntries.feeStatus, 'held'),
          ),
        );
      for (const a of awards) {
        await tx
          .update(schema.tournamentEntries)
          .set({
            prizeMinor: a.amountMinor,
            prizeStatus: 'pending',
            prizeReleaseAfter: releaseAfter,
            updatedAt: now,
          })
          .where(eq(schema.tournamentEntries.id, a.entryId));
      }
      await tx
        .update(schema.tournaments)
        .set({
          settledAt: now,
          settleTransactionId: posted.id,
          updatedAt: now,
          version: sql`${schema.tournaments.version} + 1`,
        })
        .where(eq(schema.tournaments.id, tournamentId));
      if (awards.length > 0) {
        await tx.insert(schema.outboxEvents).values(
          awards.map((a) => ({
            id: uuidv7(),
            type: 'tournament.prize_won',
            subjectId: tournamentId,
            payload: {
              tournamentId,
              title: t.title,
              userId: userOf.get(a.entryId)!,
              amountMinor: a.amountMinor,
              currency: t.currency,
              releaseAfter: releaseAfter.toISOString(),
            },
          })),
        );
      }
      return awards.map((a) => ({ userId: userOf.get(a.entryId)!, amountMinor: a.amountMinor }));
    });
  }

  /** Move prizes whose dispute window has passed from pending to available. */
  async releaseDuePrizes(now = new Date()): Promise<number> {
    const due = await db
      .select({
        id: schema.tournamentEntries.id,
        tournamentId: schema.tournamentEntries.tournamentId,
      })
      .from(schema.tournamentEntries)
      .where(
        and(
          eq(schema.tournamentEntries.prizeStatus, 'pending'),
          lte(schema.tournamentEntries.prizeReleaseAfter, now),
        ),
      )
      .limit(200);
    let paid = 0;
    for (const d of due) {
      try {
        if (await this.payOne(d.id, now)) paid += 1;
      } catch (error) {
        this.logger.error(`tournament prize ${d.id} payout failed: ${(error as Error).message}`);
      }
    }
    return paid;
  }

  private async payOne(entryId: string, now: Date): Promise<boolean> {
    return db.transaction(async (tx) => {
      const [e] = await tx
        .select()
        .from(schema.tournamentEntries)
        .where(eq(schema.tournamentEntries.id, entryId))
        .for('update', { skipLocked: true });
      if (!e || e.prizeStatus !== 'pending' || !e.prizeMinor) return false;
      if (await this.hasLiveDisputes(tx, e.tournamentId)) return false;
      const [t] = await tx
        .select({ currency: schema.tournaments.currency, title: schema.tournaments.title })
        .from(schema.tournaments)
        .where(eq(schema.tournaments.id, e.tournamentId));
      const posted = await this.ledger.post(
        {
          idempotencyKey: `tournament-payout:${entryId}`,
          kind: 'payout',
          currency: t!.currency,
          legs: payoutLegs(e.userId, e.prizeMinor),
          reference: { type: 'tournament_entry', id: entryId },
        },
        tx,
      );
      await tx
        .update(schema.tournamentEntries)
        .set({ prizeStatus: 'paid', prizePayoutTxId: posted.id, updatedAt: now })
        .where(eq(schema.tournamentEntries.id, entryId));
      await tx.insert(schema.outboxEvents).values({
        id: uuidv7(),
        type: 'wallet.winnings_available',
        subjectId: e.userId,
        payload: {
          userId: e.userId,
          amountMinor: e.prizeMinor,
          currency: t!.currency,
          source: 'tournament',
          tournamentId: e.tournamentId,
          title: t!.title,
        },
      });
      return true;
    });
  }

  private async feeTerms(
    tx: Tx,
    version: number,
    currency: string,
  ): Promise<{ feeBps: number; payoutHoldHours: number }> {
    const [row] = await tx
      .select({ params: schema.feeRules.params })
      .from(schema.feeRules)
      .where(and(eq(schema.feeRules.version, version), eq(schema.feeRules.currency, currency)));
    const params = (row?.params ?? {}) as { feeBps?: unknown; payoutHoldHours?: unknown };
    if (typeof params.feeBps !== 'number') {
      throw new Error(`No fee rule v${version} for ${currency}`);
    }
    const h = params.payoutHoldHours;
    return {
      feeBps: params.feeBps,
      payoutHoldHours:
        typeof h === 'number' && Number.isFinite(h) && h >= 0 ? h : DEFAULT_PAYOUT_HOLD_HOURS,
    };
  }
}
