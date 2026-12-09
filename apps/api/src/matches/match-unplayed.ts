import { and, inArray, isNull, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { db, schema } from '../db/client';
import { postSystemMessage } from './match-chat';

export const UNPLAYED_VOID_MESSAGE =
  'Nobody submitted a result before the deadline, so this match is void. Any stakes are back in both wallets.';

/**
 * Voids 1v1 matches nobody played (tester feedback 2026-12-07). A match is unplayed when no
 * result or no-show was ever submitted and its result deadline (agreed start + 24h when the
 * row has none) has passed. Without this, such a match stayed live forever with both stakes
 * held.
 *
 * Emits `match.voided` with reason `unplayed`: the wallet refunds every hold, the
 * broadcaster refreshes the room, and both players are notified. Tournament matches are
 * left to the tournament's own no-show rules.
 *
 * Race-safe: the UPDATE is the guard. A submission is refused once the deadline has passed,
 * so a match matched here cannot gain a result in the meantime.
 */
export async function voidUnplayedMatches(now: Date = new Date()): Promise<string[]> {
  return db.transaction(async (tx) => {
    const voided = await tx
      .update(schema.matches)
      .set({
        status: 'voided',
        voidedAt: now,
        winnerSide: null,
        decidedVia: 'unplayed',
        version: sql`${schema.matches.version} + 1`,
        updatedAt: now,
      })
      .where(
        and(
          inArray(schema.matches.status, ['accepted', 'in_progress', 'awaiting_result']),
          isNull(schema.matches.competitionId),
          sql`coalesce(${schema.matches.resultDeadline}, ${schema.matches.scheduledStartAt} + interval '24 hours') <= ${now}`,
          sql`not exists (select 1 from result_submissions rs where rs.match_id = ${schema.matches.id})`,
        ),
      )
      .returning({ id: schema.matches.id, challengeId: schema.matches.challengeId });

    for (const m of voided) {
      await tx.insert(schema.outboxEvents).values({
        id: uuidv7(),
        type: 'match.voided',
        subjectId: m.id,
        payload: { matchId: m.id, challengeId: m.challengeId, reason: 'unplayed', by: null },
      });
      await postSystemMessage(tx, m.id, UNPLAYED_VOID_MESSAGE);
    }
    return voided.map((m) => m.id);
  });
}
