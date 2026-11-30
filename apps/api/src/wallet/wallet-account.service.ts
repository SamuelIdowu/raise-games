import { Injectable } from '@nestjs/common';
import { and, asc, desc, eq, inArray, lt } from 'drizzle-orm';
import { db, schema } from '../db/client';
import { type AccountType, USER_ACCOUNT_TYPES } from '../ledger/ledger.math';
import { cursorSchemas, decodeCursor, encodeCursor } from '../shared/cursor';

export type WalletBucket = 'available' | 'held' | 'pending' | 'withdrawing';

const BUCKET: Record<(typeof USER_ACCOUNT_TYPES)[number], WalletBucket> = {
  user_available: 'available',
  user_held: 'held',
  user_pending: 'pending',
  user_withdrawing: 'withdrawing',
};

export interface WalletSummary {
  currency: string;
  availableMinor: number;
  heldMinor: number;
  pendingMinor: number;
  withdrawingMinor: number;
  /** Winnings waiting out the dispute window, soonest first. */
  pendingPayouts: Array<{
    id: string;
    matchId: string;
    amountMinor: number;
    releaseAfter: string;
  }>;
}

export interface WalletHistoryItem {
  id: string;
  at: string;
  kind: string;
  bucket: WalletBucket;
  amountMinor: number;
  reference: { type: string; id: string } | null;
}

/**
 * Sprint 18: a player's own wallet, read from the ledger. Balances are the cached account
 * balances (the nightly check proves they equal the entries); history is the player's
 * ledger entries, newest first.
 */
@Injectable()
export class WalletAccountService {
  async summary(userId: string, currency: string): Promise<WalletSummary> {
    const [accounts, payouts] = await Promise.all([
      db
        .select({
          type: schema.ledgerAccounts.accountType,
          balance: schema.ledgerAccounts.balanceMinor,
        })
        .from(schema.ledgerAccounts)
        .where(
          and(
            eq(schema.ledgerAccounts.ownerId, userId),
            eq(schema.ledgerAccounts.currency, currency),
          ),
        ),
      db
        .select({
          id: schema.payoutReleases.id,
          matchId: schema.payoutReleases.matchId,
          amountMinor: schema.payoutReleases.amountMinor,
          releaseAfter: schema.payoutReleases.releaseAfter,
        })
        .from(schema.payoutReleases)
        .where(
          and(
            eq(schema.payoutReleases.userId, userId),
            eq(schema.payoutReleases.currency, currency),
            eq(schema.payoutReleases.status, 'pending'),
          ),
        )
        .orderBy(asc(schema.payoutReleases.releaseAfter))
        .limit(50),
    ]);
    const bal = (t: AccountType) => accounts.find((a) => a.type === t)?.balance ?? 0;
    return {
      currency,
      availableMinor: bal('user_available'),
      heldMinor: bal('user_held'),
      pendingMinor: bal('user_pending'),
      withdrawingMinor: bal('user_withdrawing'),
      pendingPayouts: payouts.map((p) => ({
        id: p.id,
        matchId: p.matchId,
        amountMinor: p.amountMinor,
        releaseAfter: p.releaseAfter.toISOString(),
      })),
    };
  }

  async history(
    userId: string,
    currency: string,
    opts: { cursor?: string; limit: number },
  ): Promise<{ items: WalletHistoryItem[]; nextCursor: string | null }> {
    const cursor = decodeCursor(opts.cursor, cursorSchemas.id);
    const e = schema.ledgerEntries;
    const a = schema.ledgerAccounts;
    const t = schema.ledgerTransactions;
    const rows = await db
      .select({
        id: e.id,
        at: e.createdAt,
        amountMinor: e.amountMinor,
        type: a.accountType,
        kind: t.kind,
        referenceType: t.referenceType,
        referenceId: t.referenceId,
      })
      .from(e)
      .innerJoin(a, eq(a.id, e.accountId))
      .innerJoin(t, eq(t.id, e.transactionId))
      .where(
        and(
          eq(a.ownerId, userId),
          eq(a.currency, currency),
          inArray(a.accountType, [...USER_ACCOUNT_TYPES]),
          cursor ? lt(e.id, cursor.id) : undefined,
        ),
      )
      .orderBy(desc(e.id))
      .limit(opts.limit + 1);
    const page = rows.slice(0, opts.limit);
    const last = page[page.length - 1];
    return {
      items: page.map((r) => ({
        id: r.id,
        at: r.at.toISOString(),
        kind: r.kind,
        bucket: BUCKET[r.type as keyof typeof BUCKET],
        amountMinor: r.amountMinor,
        reference:
          r.referenceType && r.referenceId ? { type: r.referenceType, id: r.referenceId } : null,
      })),
      nextCursor: rows.length > opts.limit && last ? encodeCursor({ id: last.id }) : null,
    };
  }
}
