import { Injectable, Logger } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { db } from '../db/client';
import { ProviderRegistry } from './provider.registry';
import { walletAgrees } from './reconciliation.rules';

/** Grace period before an unfinished money step counts as stuck. */
export const RECONCILE_GRACE = '1 hour';

/**
 * How long a deposit may wait for the provider's settlement before it is reported. Monnify
 * settles T+1 on working days, so a Friday deposit can settle on Monday: 96 hours.
 */
export const SETTLEMENT_GRACE_HOURS = 96;

/**
 * Fee assumed for an in-flight withdrawal the provider has not quoted a fee for. Monnify
 * transfer fees are tens of naira; ₦100 leaves room without hiding a real difference.
 */
export const TRANSFER_FEE_ALLOWANCE_MINOR = 10_000;

export type ReconciliationIssue =
  | { kind: 'webhook_unposted'; provider: string; eventId: string }
  | { kind: 'webhook_stuck'; provider: string; eventId: string; outcome: string | null }
  | { kind: 'hold_unsettled'; holdId: string; matchId: string; matchStatus: string }
  /** A stake still held for a challenge that closed (or was accepted) without its match. */
  | { kind: 'hold_orphaned'; holdId: string; challengeId: string; challengeStatus: string }
  | { kind: 'hold_missing_transaction'; holdId: string; status: string }
  /** Sprint 22: our clearing account and the provider's own balance disagree. */
  | {
      kind: 'provider_balance_mismatch';
      provider: string;
      currency: string;
      ledgerMinor: number;
      providerMinor: number;
      /** Withdrawals in processing (plus fees): the wallet may be this much lower. */
      inFlightMinor: number;
    }
  /** Deposits waiting for the provider's settlement past SETTLEMENT_GRACE_HOURS. */
  | {
      kind: 'settlement_overdue';
      provider: string;
      currency: string;
      pendingMinor: number;
      overdueMinor: number;
    }
  | { kind: 'provider_unreachable'; provider: string; currency: string; error: string };

export interface ReconciliationReport {
  ok: boolean;
  checkedAt: string;
  issues: ReconciliationIssue[];
}

/**
 * Ledger reconciliation (audit B30; PRD "Early technical foundations": "…a reconciliation
 * job"; TA: provider webhooks "reconciled daily").
 *
 * The nightly invariant check proves the books balance internally. This proves they agree
 * with what happened outside them:
 *
 * - every provider callback recorded as applied has its ledger posting;
 * - no callback sits unprocessed, or failed, past the grace period;
 * - no stake is still held after its match ended (a missed release or refund), nor after
 *   its challenge expired or was cancelled without a match;
 * - every non-zero hold and settlement points at the ledger transaction that moved it.
 *
 * Sprint 22: and that each provider's own wallet balance equals what our clearing account
 * says it holds (the clearing account mirrors money outside the platform). Read-only; issues
 * are logged as `ledger.reconciliation` and counted by the ops `ledger_imbalance` alert.
 */
@Injectable()
export class ReconciliationService {
  private readonly logger = new Logger(ReconciliationService.name);

  constructor(private readonly providers: ProviderRegistry) {}

  async reconcile(): Promise<ReconciliationReport> {
    const issues: ReconciliationIssue[] = [];
    const grace = sql.raw(`interval '${RECONCILE_GRACE}'`);

    const unposted = await db.execute<{ provider: string; event_id: string }>(sql`
      SELECT w.provider, w.event_id
      FROM provider_webhook_events w
      WHERE w.outcome = 'applied'
        AND NOT EXISTS (
          SELECT 1 FROM ledger_transactions t
          WHERE t.reference_type = 'provider_event' AND t.reference_id = w.event_id)`);
    for (const r of unposted.rows) {
      issues.push({ kind: 'webhook_unposted', provider: r.provider, eventId: r.event_id });
    }

    const stuck = await db.execute<{ provider: string; event_id: string; outcome: string | null }>(
      sql`
      SELECT provider, event_id, outcome
      FROM provider_webhook_events
      WHERE (processed_at IS NULL AND received_at < now() - ${grace})
         OR outcome LIKE 'failed%'`,
    );
    for (const r of stuck.rows) {
      issues.push({
        kind: 'webhook_stuck',
        provider: r.provider,
        eventId: r.event_id,
        outcome: r.outcome,
      });
    }

    const unsettled = await db.execute<{ id: string; match_id: string; status: string }>(sql`
      SELECT h.id, h.match_id, m.status
      FROM ledger_holds h
      JOIN matches m ON m.id = h.match_id
      WHERE h.status = 'held'
        AND m.status IN ('confirmed', 'resolved', 'cancelled', 'expired', 'forfeited', 'voided')
        AND m.updated_at < now() - ${grace}`);
    for (const r of unsettled.rows) {
      issues.push({
        kind: 'hold_unsettled',
        holdId: r.id,
        matchId: r.match_id,
        matchStatus: r.status,
      });
    }

    // A hold with no match belongs to an unaccepted challenge: once that challenge expires or
    // is cancelled it must be refunded, and an accepted one moves its holds onto the match.
    const orphaned = await db.execute<{ id: string; challenge_id: string; status: string }>(sql`
      SELECT h.id, h.challenge_id, c.status
      FROM ledger_holds h
      JOIN challenges c ON c.id = h.challenge_id
      WHERE h.status = 'held'
        AND h.match_id IS NULL
        AND c.status IN ('accepted', 'cancelled', 'expired')
        AND c.updated_at < now() - ${grace}`);
    for (const r of orphaned.rows) {
      issues.push({
        kind: 'hold_orphaned',
        holdId: r.id,
        challengeId: r.challenge_id,
        challengeStatus: r.status,
      });
    }

    // Zero-stake holds (all of Stage 1) post nothing, so they carry no transaction.
    const missing = await db.execute<{ id: string; status: string }>(sql`
      SELECT id, status FROM ledger_holds
      WHERE amount_minor <> 0
        AND (hold_transaction_id IS NULL
          OR (status IN ('released', 'refunded') AND settle_transaction_id IS NULL))`);
    for (const r of missing.rows) {
      issues.push({ kind: 'hold_missing_transaction', holdId: r.id, status: r.status });
    }

    issues.push(...(await this.providerBalances()));

    const report = { ok: issues.length === 0, checkedAt: new Date().toISOString(), issues };
    if (!report.ok) {
      this.logger.error({ event: 'ledger.reconciliation', issues }, 'ledger reconciliation failed');
    }
    return report;
  }

  /**
   * Sprint 22, reworked: for each provider and currency, its wallet balance must match our
   * clearing account (which goes negative as money comes in). What the check allows for:
   *
   * - Deposits the provider has not settled yet are not in its wallet: they sit in
   *   `provider_settlement` until its settlement callback, so clearing already excludes them.
   * - Collections settled to the platform's bank, and money the platform moved in or out of
   *   the wallet itself, are booked against `platform_treasury` (settlement callback, admin
   *   "record wallet transfer"), so clearing follows them too.
   * - A withdrawal in processing may already have left the wallet (the provider debits it
   *   when the transfer starts, we book it when paid). The wallet may be lower than the
   *   books by up to the in-flight amounts plus their fees, and still be correct.
   *
   * Also flags deposits waiting for settlement longer than SETTLEMENT_GRACE_HOURS.
   */
  async providerBalances(): Promise<ReconciliationIssue[]> {
    const issues: ReconciliationIssue[] = [];
    for (const provider of this.providers.all()) {
      const rows = await db.execute<{ currency: string; balance: string }>(sql`
        SELECT currency, balance_minor::text AS balance FROM ledger_accounts
        WHERE account_type = 'provider_clearing' AND account_ref = ${`provider:${provider.name}:clearing`}`);
      for (const r of rows.rows) {
        const ledgerMinor = -Number(r.balance);
        try {
          const providerMinor = await provider.walletBalance(r.currency);
          const inFlightMinor = await this.inFlightWithdrawals(provider.name, r.currency);
          if (!walletAgrees(providerMinor, ledgerMinor, inFlightMinor)) {
            issues.push({
              kind: 'provider_balance_mismatch',
              provider: provider.name,
              currency: r.currency,
              ledgerMinor,
              providerMinor,
              inFlightMinor,
            });
          }
        } catch (error) {
          issues.push({
            kind: 'provider_unreachable',
            provider: provider.name,
            currency: r.currency,
            error: (error as Error).message,
          });
        }
      }
      issues.push(...(await this.overdueSettlements(provider.name)));
    }
    return issues;
  }

  /**
   * Withdrawals in processing with this provider: what may already have left its wallet.
   * The fee is the one the provider quoted, or TRANSFER_FEE_ALLOWANCE_MINOR when it has not.
   */
  private async inFlightWithdrawals(provider: string, currency: string): Promise<number> {
    const { rows } = await db.execute<{ total: string }>(sql`
      SELECT coalesce(sum(amount_minor + coalesce(provider_fee_minor, ${TRANSFER_FEE_ALLOWANCE_MINOR})), 0)::text AS total
      FROM withdrawals
      WHERE provider = ${provider} AND currency = ${currency} AND status = 'processing'`);
    return Number(rows[0]?.total ?? 0);
  }

  /**
   * Deposits still waiting for settlement beyond the grace period: more is waiting than
   * the provider received (net of its fees) inside the window, so an older settlement
   * never arrived (a lost callback, or a settlement Monnify is holding).
   */
  private async overdueSettlements(provider: string): Promise<ReconciliationIssue[]> {
    const { rows } = await db.execute<{ currency: string; pending: string; recent: string }>(sql`
      SELECT a.currency,
             (-a.balance_minor)::text AS pending,
             (-coalesce(sum(e.amount_minor) FILTER (
               WHERE t.kind <> 'settlement'
                 AND e.created_at >= now() - make_interval(hours => ${SETTLEMENT_GRACE_HOURS})), 0))::text AS recent
      FROM ledger_accounts a
      LEFT JOIN ledger_entries e ON e.account_id = a.id
      LEFT JOIN ledger_transactions t ON t.id = e.transaction_id
      WHERE a.account_type = 'provider_settlement'
        AND a.account_ref = ${`provider:${provider}:settlement`}
      GROUP BY a.id, a.currency, a.balance_minor`);
    const issues: ReconciliationIssue[] = [];
    for (const r of rows) {
      const pendingMinor = Number(r.pending);
      const recentMinor = Math.max(0, Number(r.recent));
      if (pendingMinor > recentMinor) {
        issues.push({
          kind: 'settlement_overdue',
          provider,
          currency: r.currency,
          pendingMinor,
          overdueMinor: pendingMinor - recentMinor,
        });
      }
    }
    return issues;
  }
}
