import { Injectable, Logger } from '@nestjs/common';
import { and, asc, eq, lte, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { db, schema } from '../db/client';
import type { Tx } from '../db/tx';
import { payoutLegs } from '../ledger/ledger.math';
import { LedgerService } from '../ledger/ledger.service';

/**
 * Dispute statuses that still hold winnings back. A `ruled` dispute releases: its payout
 * row was written at the ruling with a fresh window, which is the appeal's time to land.
 * `final` is closed for good.
 */
export const ACTIVE_DISPUTE_STATUSES = ['open', 'awaiting_info', 'reviewed', 'appealed'] as const;

/**
 * Sprint 18 (owner decision 2026-11-28: winnings wait for the dispute window). Moves due
 * winnings from `user_pending` to `user_available`. Runs every few minutes from
 * `LedgerJobs`; each row is its own transaction, locked with SKIP LOCKED, and the posting
 * is idempotent on `payout:<row id>`, so overlapping runs or instances cannot pay twice.
 */
@Injectable()
export class PayoutsService {
  private readonly logger = new Logger(PayoutsService.name);

  constructor(private readonly ledger: LedgerService) {}

  async releaseDue(now = new Date(), limit = 200): Promise<{ paid: number; failed: number }> {
    const due = await db
      .select({ id: schema.payoutReleases.id })
      .from(schema.payoutReleases)
      .where(
        and(
          eq(schema.payoutReleases.status, 'pending'),
          lte(schema.payoutReleases.releaseAfter, now),
          noActiveDispute(),
        ),
      )
      .orderBy(asc(schema.payoutReleases.releaseAfter))
      .limit(limit);

    let paid = 0;
    let failed = 0;
    for (const { id } of due) {
      try {
        if (await db.transaction((tx) => this.payOne(tx, id, now))) paid++;
      } catch (error) {
        failed++;
        this.logger.error(
          { event: 'wallet.payout_failed', payoutReleaseId: id },
          `payout ${id} failed: ${(error as Error).message}`,
        );
      }
    }
    return { paid, failed };
  }

  private async payOne(tx: Tx, id: string, now: Date): Promise<boolean> {
    const [r] = await tx
      .select()
      .from(schema.payoutReleases)
      .where(
        and(
          eq(schema.payoutReleases.id, id),
          eq(schema.payoutReleases.status, 'pending'),
          lte(schema.payoutReleases.releaseAfter, now),
          noActiveDispute(),
        ),
      )
      .for('update', { skipLocked: true });
    if (!r) return false; // paid, cancelled, disputed or locked by another run meanwhile

    const posted = await this.ledger.post(
      {
        idempotencyKey: `payout:${r.id}`,
        kind: 'payout',
        currency: r.currency,
        legs: payoutLegs(r.userId, r.amountMinor),
        reference: { type: 'match', id: r.matchId },
      },
      tx,
    );
    await tx
      .update(schema.payoutReleases)
      .set({ status: 'paid', payoutTransactionId: posted.id, updatedAt: new Date() })
      .where(eq(schema.payoutReleases.id, r.id));
    // Sprint 19: tell the player the winnings can now be withdrawn.
    await tx.insert(schema.outboxEvents).values({
      id: uuidv7(),
      type: 'wallet.winnings_available',
      subjectId: r.userId,
      payload: {
        userId: r.userId,
        matchId: r.matchId,
        amountMinor: r.amountMinor,
        currency: r.currency,
      },
    });
    return true;
  }
}

function noActiveDispute() {
  return sql`not exists (
    select 1 from ${schema.disputes} d
    where d.match_id = ${schema.payoutReleases.matchId}
      and d.status in (${sql.join(
        ACTIVE_DISPUTE_STATUSES.map((s) => sql`${s}`),
        sql`, `,
      )})
  )`;
}
