import {
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { and, eq, gte, inArray, isNull, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import type { AuthedUser } from '../auth/jwt-auth.guard';
import { db, schema } from '../db/client';
import type { Tx } from '../db/tx';
import { disputeRuledEventSchema } from '../disputes/dispute-events';
import {
  type HeldStake,
  depositLegs,
  providerFeeLegs,
  settlementLegs,
  winningsOf,
} from '../ledger/ledger.math';
import { LedgerService } from '../ledger/ledger.service';
import { getStanding } from '../moderation/standing';
import type { OutboxEvent } from '../realtime/outbox-relay';
import { FlagsService } from './flags.service';
import { type LimitPeriod, type Limits, limitPeriodStarts, settlePending } from './limits';
import { ProviderRegistry } from './provider.registry';
import type {
  CallbackHeaders,
  ProviderCallback,
  VerifiedCallback,
  WalletProviderPort,
} from './wallet-provider.port';
import { WithdrawalsService } from './withdrawals.service';
import { type StakeDecision, type StakeRule, decideStake, effectiveCap } from './stake-policy';

/** Outbox events the ledger consumer settles (TA Stage 2 flow). */
export const WALLET_EVENT_TYPES = [
  'challenge.accepted',
  // Sprint 18: the poster's stake is held at create, so a challenge that closes before
  // anyone accepts must give it back.
  'challenge.cancelled',
  'challenge.declined',
  'challenge.expired',
  'match.confirmed',
  'match.forfeited',
  'match.cancelled',
  'match.voided',
  'dispute.ruled',
] as const;

/**
 * How long winnings wait in `user_pending` when the challenge's fee schedule does not say
 * (`params.payoutHoldHours`). 48h is the owner's decision (2026-11-28); a fee schedule
 * version can still set its own value. A longer hold delays a payout, it never loses money.
 */
export const DEFAULT_PAYOUT_HOLD_HOURS = 48;

export { INSUFFICIENT_BALANCE } from './wallet-errors';
import { INSUFFICIENT_BALANCE } from './wallet-errors';

interface FeeTerms {
  feeBps: number;
  payoutHoldHours: number;
}

/**
 * Sprint 13 (F13.2–F13.4) and Sprint 18: stake checks, holds, settlement and webhooks.
 *
 * Every challenge goes through this path, Stage 1 included. Holds are placed inside the
 * request that creates the obligation (create for the poster, accept for the acceptor), so
 * a player can never be matched on money they do not have. Results settle through the
 * outbox consumer; winnings wait in `user_pending` until the dispute window closes
 * (`PayoutsService`). With a zero stake the provider posts nothing.
 */
@Injectable()
export class WalletService {
  private readonly logger = new Logger(WalletService.name);

  constructor(
    private readonly providers: ProviderRegistry,
    private readonly flags: FlagsService,
    private readonly ledger: LedgerService,
    private readonly withdrawals: WithdrawalsService,
  ) {}

  // ---------------------------------------------------------------- stake checks (F13.3)

  /** Decide whether `userId` may put up this stake. Never throws; see `assertStake`. */
  async checkStake(userId: string, stakeMinor: number, currency: string): Promise<StakeDecision> {
    const [u] = await db
      .select({ tier: schema.users.identityTier, state: schema.users.jurisdictionState })
      .from(schema.users)
      .where(eq(schema.users.id, userId));
    if (!u) return { ok: false, code: 'invalid', message: 'Unknown player' };

    const [rules, restrictions, currencyAllowed, realMoneyEnabled] = await Promise.all([
      db
        .select({
          scope: schema.stakeLimitRules.scope,
          key: schema.stakeLimitRules.key,
          currency: schema.stakeLimitRules.currency,
          maxStakeMinor: schema.stakeLimitRules.maxStakeMinor,
        })
        .from(schema.stakeLimitRules)
        .where(
          and(
            eq(schema.stakeLimitRules.active, true),
            eq(schema.stakeLimitRules.currency, currency),
          ),
        ),
      this.restrictionsOf(userId),
      this.flags.isEnabled(`currency:${currency}`, { jurisdiction: u.state }),
      this.flags.isEnabled('real_money_stakes', { jurisdiction: u.state }),
    ]);
    return decideStake({
      stakeMinor,
      currency,
      tier: u.tier,
      restrictions,
      rules: rules as StakeRule[],
      currencyAllowed,
      realMoneyEnabled,
      spendLimits: stakeMinor > 0 ? await this.stakeSpend(userId, currency) : [],
    });
  }

  async assertStake(userId: string, stakeMinor: number, currency: string): Promise<void> {
    const d = await this.checkStake(userId, stakeMinor, currency);
    if (!d.ok)
      throw new ForbiddenException({ message: d.message, code: d.code, capMinor: d.capMinor });
  }

  /**
   * Sprint 20: the player's own stake limits and what they have staked in each window.
   * Refunded stakes do not count; held and settled ones do.
   */
  async stakeSpend(
    userId: string,
    currency: string,
    now = new Date(),
  ): Promise<Array<{ period: LimitPeriod; limitMinor: number; usedMinor: number }>> {
    const limits = await this.currentLimits(userId, now, 'stake');
    const starts = limitPeriodStarts(now);
    const out: Array<{ period: LimitPeriod; limitMinor: number; usedMinor: number }> = [];
    for (const period of ['daily', 'weekly', 'monthly'] as const) {
      const limitMinor = limits[period];
      if (limitMinor === null) continue;
      const [row] = await db
        .select({ total: sql<string>`coalesce(sum(${schema.ledgerHolds.amountMinor}), 0)::text` })
        .from(schema.ledgerHolds)
        .where(
          and(
            eq(schema.ledgerHolds.userId, userId),
            eq(schema.ledgerHolds.currency, currency),
            inArray(schema.ledgerHolds.status, ['held', 'released']),
            gte(schema.ledgerHolds.createdAt, starts[period]),
          ),
        );
      out.push({ period, limitMinor, usedMinor: Number(row?.total ?? 0) });
    }
    return out;
  }

  /** Sprint 20: deposits credited to the player in each window with a deposit limit. */
  async depositSpend(
    userId: string,
    currency: string,
    now = new Date(),
    tx?: Tx,
  ): Promise<Array<{ period: LimitPeriod; limitMinor: number; usedMinor: number }>> {
    const limits = await this.currentLimits(userId, now, 'deposit', tx);
    const starts = limitPeriodStarts(now);
    const out: Array<{ period: LimitPeriod; limitMinor: number; usedMinor: number }> = [];
    for (const period of ['daily', 'weekly', 'monthly'] as const) {
      const limitMinor = limits[period];
      if (limitMinor === null) continue;
      const { rows } = await (tx ?? db).execute<{ total: string }>(sql`
        SELECT coalesce(sum(e.amount_minor), 0)::text AS total
        FROM ledger_entries e
        JOIN ledger_accounts a ON a.id = e.account_id
        JOIN ledger_transactions t ON t.id = e.transaction_id
        WHERE a.owner_id = ${userId} AND a.account_type = 'user_available'
          AND a.currency = ${currency} AND t.kind = 'deposit'
          AND e.created_at >= ${starts[period].toISOString()}`);
      out.push({ period, limitMinor, usedMinor: Number(rows[0]?.total ?? 0) });
    }
    return out;
  }

  /** The player's stake or deposit limits now (a pending loosening applies once due). */
  private async currentLimits(
    userId: string,
    now: Date,
    kind: 'stake' | 'deposit',
    tx?: Tx,
  ): Promise<Limits> {
    const [r] = await (tx ?? db)
      .select()
      .from(schema.limitSettings)
      .where(eq(schema.limitSettings.userId, userId));
    if (!r) return { daily: null, weekly: null, monthly: null };
    const state =
      kind === 'stake'
        ? {
            limits: {
              daily: r.dailyStakeLimitMinor,
              weekly: r.weeklyStakeLimitMinor,
              monthly: r.monthlyStakeLimitMinor,
            },
            pending: r.pendingLimits as Partial<Limits> | null,
            pendingEffectiveAt: r.pendingEffectiveAt,
          }
        : {
            limits: {
              daily: r.dailyDepositLimitMinor,
              weekly: r.weeklyDepositLimitMinor,
              monthly: r.monthlyDepositLimitMinor,
            },
            pending: r.pendingDepositLimits as Partial<Limits> | null,
            pendingEffectiveAt: r.pendingDepositEffectiveAt,
          };
    return settlePending({ ...state, selfExcludedUntil: null }, now).limits;
  }

  /** Account restrictions that map to stake-limit rules ('fraud_limited', 'self_excluded'). */
  async restrictionsOf(userId: string): Promise<string[]> {
    const out: string[] = [];
    const [limits] = await db
      .select({ until: schema.limitSettings.selfExcludedUntil })
      .from(schema.limitSettings)
      .where(eq(schema.limitSettings.userId, userId));
    if (limits?.until && limits.until > new Date()) out.push('self_excluded');
    // Same signal counts and thresholds as the moderation console (F12.4).
    if ((await getStanding(userId)).autoLimit.limited) out.push('fraud_limited');
    return out;
  }

  /**
   * Sprint 21: what the create-challenge sheet needs to offer a stake: whether staking is
   * open for this player now, their cap, balance, the active fee and bands, and why not.
   */
  async stakingInfo(userId: string, currency: string) {
    const [u] = await db
      .select({ tier: schema.users.identityTier, state: schema.users.jurisdictionState })
      .from(schema.users)
      .where(eq(schema.users.id, userId));
    if (!u) throw new ForbiddenException();
    const [rules, restrictions, currencyAllowed, realMoneyEnabled, [fee], available] =
      await Promise.all([
        db
          .select({
            scope: schema.stakeLimitRules.scope,
            key: schema.stakeLimitRules.key,
            currency: schema.stakeLimitRules.currency,
            maxStakeMinor: schema.stakeLimitRules.maxStakeMinor,
          })
          .from(schema.stakeLimitRules)
          .where(
            and(
              eq(schema.stakeLimitRules.active, true),
              eq(schema.stakeLimitRules.currency, currency),
            ),
          ),
        this.restrictionsOf(userId),
        this.flags.isEnabled(`currency:${currency}`, { jurisdiction: u.state }),
        this.flags.isEnabled('real_money_stakes', { jurisdiction: u.state }),
        db
          .select({ version: schema.feeRules.version, params: schema.feeRules.params })
          .from(schema.feeRules)
          .where(and(eq(schema.feeRules.currency, currency), eq(schema.feeRules.active, true)))
          .limit(1),
        this.ledger.balance({ type: 'user_available', owner: userId }, currency),
      ]);
    const params = (fee?.params ?? {}) as {
      feeBps?: unknown;
      payoutHoldHours?: unknown;
      stakeBands?: unknown;
    };
    const capMinor = effectiveCap({
      currency,
      tier: u.tier,
      restrictions,
      rules: rules as StakeRule[],
    });
    const reason = restrictions.includes('self_excluded')
      ? 'self_excluded'
      : !currencyAllowed || !realMoneyEnabled
        ? 'not_available'
        : typeof params.feeBps !== 'number'
          ? 'fees_not_set'
          : capMinor <= 0
            ? restrictions.includes('fraud_limited')
              ? 'restricted'
              : 'verify_identity'
            : null;
    return {
      currency,
      enabled: reason === null,
      reason,
      capMinor,
      availableMinor: available,
      identityTier: u.tier,
      feeBps: typeof params.feeBps === 'number' ? params.feeBps : null,
      payoutHoldHours:
        typeof params.payoutHoldHours === 'number'
          ? params.payoutHoldHours
          : DEFAULT_PAYOUT_HOLD_HOURS,
      stakeBands: Array.isArray(params.stakeBands)
        ? (params.stakeBands as Array<{ label: string; minMinor: number; maxMinor: number }>)
        : [],
      limits: await this.stakeSpend(userId, currency),
    };
  }

  /**
   * Sprint 19: the fee schedule a new challenge is created under (the active version for
   * its currency). A staked challenge needs one; with no active schedule the owner has not
   * set a fee yet, so staked play is refused rather than given a fee nobody chose.
   */
  async feeScheduleVersionFor(currency: string, stakeMinor: number): Promise<number> {
    const [active] = await db
      .select({ version: schema.feeRules.version })
      .from(schema.feeRules)
      .where(and(eq(schema.feeRules.currency, currency), eq(schema.feeRules.active, true)))
      .limit(1);
    if (active) return active.version;
    if (stakeMinor > 0) {
      throw new ForbiddenException({
        code: 'fees_not_set',
        message: 'Staked challenges are not available yet.',
      });
    }
    return 1;
  }

  // ---------------------------------------------------------------- holds (Sprint 18)

  /**
   * Hold one player's stake for a challenge, in the caller's transaction. Idempotent per
   * (challenge, player): a second call is a no-op apart from attaching the match. A stake
   * the player's available balance does not cover is refused with 409
   * `insufficient_balance`, and the caller's transaction rolls back with it.
   */
  async holdStake(
    tx: Tx,
    input: {
      challengeId: string;
      matchId: string | null;
      userId: string;
      currency: string;
      amountMinor: number;
      /** Shown when the balance falls short (the acceptor sees a different line for the poster). */
      shortMessage?: string;
    },
  ): Promise<void> {
    const [u] = await tx
      .select({ state: schema.users.jurisdictionState })
      .from(schema.users)
      .where(eq(schema.users.id, input.userId));
    const provider = await this.providers.resolve(u?.state ?? null);
    const [hold] = await tx
      .insert(schema.ledgerHolds)
      .values({
        id: uuidv7(),
        challengeId: input.challengeId,
        matchId: input.matchId,
        userId: input.userId,
        provider: provider.name,
        currency: input.currency,
        amountMinor: input.amountMinor,
      })
      .onConflictDoNothing({
        target: [schema.ledgerHolds.challengeId, schema.ledgerHolds.userId],
      })
      .returning({ id: schema.ledgerHolds.id });
    if (!hold) {
      if (input.matchId) await this.attachMatch(tx, input.challengeId, input.matchId);
      return;
    }

    let txnId: string | null;
    try {
      txnId = await provider.hold(
        {
          key: `hold:${input.challengeId}:${input.userId}`,
          userId: input.userId,
          currency: input.currency,
          amountMinor: input.amountMinor,
        },
        tx,
      );
    } catch (error) {
      if (
        error instanceof UnprocessableEntityException &&
        /insufficient funds/i.test(error.message)
      ) {
        throw new ConflictException({
          code: INSUFFICIENT_BALANCE,
          message: input.shortMessage ?? 'Your wallet balance does not cover this stake.',
        });
      }
      throw error;
    }
    if (txnId) {
      await tx
        .update(schema.ledgerHolds)
        .set({ holdTransactionId: txnId })
        .where(eq(schema.ledgerHolds.id, hold.id));
    }
  }

  /** The poster's hold was placed before the match existed; point it at the match. */
  async attachMatch(tx: Tx, challengeId: string, matchId: string): Promise<void> {
    await tx
      .update(schema.ledgerHolds)
      .set({ matchId, updatedAt: new Date() })
      .where(
        and(eq(schema.ledgerHolds.challengeId, challengeId), isNull(schema.ledgerHolds.matchId)),
      );
  }

  // ---------------------------------------------------------------- outbox consumer (F13.2)

  async handle(event: OutboxEvent): Promise<void> {
    await db.transaction(async (tx) => {
      switch (event.type) {
        case 'challenge.accepted': {
          const p = event.payload as { challengeId: string; acceptorId: string; matchId: string };
          await this.placeHolds(tx, p.challengeId, p.matchId);
          return;
        }
        case 'challenge.cancelled': {
          // A late cancel (after accept) is settled by its `match.cancelled` event.
          const p = event.payload as { challengeId: string; matchId?: string | null };
          if (!p.matchId) await this.refundUnaccepted(tx, p.challengeId);
          return;
        }
        case 'challenge.declined': {
          const p = event.payload as { challengeId: string; closed?: boolean };
          if (p.closed) await this.refundUnaccepted(tx, p.challengeId);
          return;
        }
        case 'challenge.expired': {
          const p = event.payload as { challengeId: string };
          await this.refundUnaccepted(tx, p.challengeId);
          return;
        }
        case 'match.confirmed': {
          const p = event.payload as {
            matchId: string;
            winnerUserId: string | null;
            draw: boolean;
          };
          const key = `match.confirmed:${p.matchId}`;
          if (p.draw || !p.winnerUserId) await this.refund(tx, p.matchId, key);
          else await this.release(tx, p.matchId, p.winnerUserId, key);
          return;
        }
        case 'match.forfeited': {
          const p = event.payload as { matchId: string; winnerUserId: string };
          await this.release(tx, p.matchId, p.winnerUserId, `match.forfeited:${p.matchId}`);
          return;
        }
        case 'match.cancelled': {
          const p = event.payload as { matchId: string };
          await this.refund(tx, p.matchId, `match.cancelled:${p.matchId}`);
          return;
        }
        // Audit B22: a moderator voided a live match; every stake goes back.
        case 'match.voided': {
          const p = event.payload as { matchId: string };
          await this.refund(tx, p.matchId, `match.voided:${p.matchId}`);
          return;
        }
        case 'dispute.ruled': {
          const p = disputeRuledEventSchema.parse(event.payload);
          const key = `dispute.ruled:${p.disputeId}:${p.round}`;
          // ratingAction is the contract for "what ratings and holds must do" (Sprint 9).
          if (p.ratingAction === 'reverse' || p.ratingAction === 'reverse_and_apply') {
            await this.reverseSettlement(tx, p.matchId, `${key}:reverse`);
          }
          if (p.ratingAction === 'apply' || p.ratingAction === 'reverse_and_apply') {
            if (p.void || p.draw || !p.winnerUserId) await this.refund(tx, p.matchId, key);
            else await this.release(tx, p.matchId, p.winnerUserId, key);
          } else if (p.void) {
            await this.refund(tx, p.matchId, key);
          }
          return;
        }
      }
    });
  }

  /**
   * Fallback for holds missing at settlement time (challenges created before Sprint 18, or
   * rows written outside the request path). The request path has normally held both
   * stakes already, so this only attaches the match.
   */
  private async placeHolds(tx: Tx, challengeId: string, matchId: string): Promise<void> {
    const [c] = await tx
      .select({
        stake: schema.challenges.stakeAmountMinor,
        currency: schema.challenges.currency,
      })
      .from(schema.challenges)
      .where(eq(schema.challenges.id, challengeId));
    if (!c) return;
    const sides = await tx
      .select({ userId: schema.matchSides.userId })
      .from(schema.matchSides)
      .where(eq(schema.matchSides.matchId, matchId));
    for (const side of sides) {
      await this.holdStake(tx, {
        challengeId,
        matchId,
        userId: side.userId,
        currency: c.currency,
        amountMinor: c.stake,
      });
    }
    await this.attachMatch(tx, challengeId, matchId);
  }

  private async heldFor(tx: Tx, matchId: string) {
    // The relay retries a failed `challenge.accepted` later; settle only after holds exist.
    const [any] = await tx
      .select({ id: schema.ledgerHolds.id })
      .from(schema.ledgerHolds)
      .where(eq(schema.ledgerHolds.matchId, matchId))
      .limit(1);
    if (!any) {
      const [m] = await tx
        .select({ challengeId: schema.matches.challengeId })
        .from(schema.matches)
        .where(eq(schema.matches.id, matchId));
      if (m) await this.placeHolds(tx, m.challengeId, matchId);
    }
    return tx
      .select()
      .from(schema.ledgerHolds)
      .where(and(eq(schema.ledgerHolds.matchId, matchId), eq(schema.ledgerHolds.status, 'held')))
      .for('update');
  }

  /**
   * Winnings go to the winner's pending balance with a `payout_releases` row; the payout
   * job makes them available once the dispute window has closed.
   */
  private async release(tx: Tx, matchId: string, winnerUserId: string, key: string) {
    const holds = await this.heldFor(tx, matchId);
    if (holds.length === 0) return; // already settled (redelivery) or never held
    const terms = await this.feeTermsFor(tx, matchId, holds);
    const provider = this.providers.byName(holds[0]!.provider);
    const stakes = holds.map(toStake);
    const txnId = await provider.release(
      {
        key: `settle:${key}`,
        holds: stakes,
        winnerUserId,
        feeBps: terms.feeBps,
        currency: holds[0]!.currency,
        matchId,
      },
      tx,
    );
    await this.markSettled(tx, holds, 'released', txnId);

    const winnings = winningsOf(stakes, terms.feeBps);
    if (txnId && winnings > 0) {
      await tx
        .insert(schema.payoutReleases)
        .values({
          id: uuidv7(),
          matchId,
          userId: winnerUserId,
          currency: holds[0]!.currency,
          amountMinor: winnings,
          settleTransactionId: txnId,
          releaseAfter: new Date(Date.now() + terms.payoutHoldHours * 3_600_000),
        })
        .onConflictDoNothing({ target: schema.payoutReleases.settleTransactionId });
    }
  }

  private async refund(tx: Tx, matchId: string, key: string) {
    const holds = await this.heldFor(tx, matchId);
    if (holds.length === 0) return;
    const provider = this.providers.byName(holds[0]!.provider);
    const txnId = await provider.refund(
      {
        key: `settle:${key}`,
        holds: holds.map(toStake),
        currency: holds[0]!.currency,
        reference: { type: 'match', id: matchId },
      },
      tx,
    );
    await this.markSettled(tx, holds, 'refunded', txnId);
  }

  /** A challenge closed before anyone accepted it: the poster's stake goes back. */
  private async refundUnaccepted(tx: Tx, challengeId: string) {
    const holds = await tx
      .select()
      .from(schema.ledgerHolds)
      .where(
        and(
          eq(schema.ledgerHolds.challengeId, challengeId),
          isNull(schema.ledgerHolds.matchId),
          eq(schema.ledgerHolds.status, 'held'),
        ),
      )
      .for('update');
    if (holds.length === 0) return;
    const provider = this.providers.byName(holds[0]!.provider);
    const txnId = await provider.refund(
      {
        key: `settle:challenge.closed:${challengeId}`,
        holds: holds.map(toStake),
        currency: holds[0]!.currency,
        reference: { type: 'challenge', id: challengeId },
      },
      tx,
    );
    await this.markSettled(tx, holds, 'refunded', txnId);
  }

  /**
   * An appeal changed the ruling: undo the earlier settlement so the holds are live again.
   * Winnings still pending are cancelled; winnings already paid out are moved back first,
   * which fails (and stops this event for a human) if the player has spent or withdrawn
   * them. The dispute window exists so that this is rare.
   */
  private async reverseSettlement(tx: Tx, matchId: string, key: string) {
    const settled = await tx
      .select()
      .from(schema.ledgerHolds)
      .where(
        and(
          eq(schema.ledgerHolds.matchId, matchId),
          inArray(schema.ledgerHolds.status, ['released', 'refunded']),
        ),
      )
      .for('update');
    if (settled.length === 0) return;
    const txnId = settled[0]!.settleTransactionId;
    if (txnId) {
      const releases = await tx
        .select()
        .from(schema.payoutReleases)
        .where(eq(schema.payoutReleases.settleTransactionId, txnId))
        .for('update');
      for (const r of releases) {
        if (r.status === 'paid' && r.payoutTransactionId) {
          try {
            await this.ledger.reverse(r.payoutTransactionId, `${key}:payout:${r.id}`, tx);
          } catch (error) {
            this.logger.error(
              {
                event: 'wallet.clawback_blocked',
                matchId,
                userId: r.userId,
                payoutReleaseId: r.id,
              },
              'winnings already paid out cannot be taken back; needs a moderator',
            );
            throw error;
          }
        }
        if (r.status !== 'cancelled') {
          await tx
            .update(schema.payoutReleases)
            .set({ status: 'cancelled', updatedAt: new Date() })
            .where(eq(schema.payoutReleases.id, r.id));
        }
      }
      await this.providers.byName(settled[0]!.provider).reverse({ key, transactionId: txnId }, tx);
    }
    await tx
      .update(schema.ledgerHolds)
      .set({ status: 'held', settleTransactionId: null, updatedAt: new Date() })
      .where(
        inArray(
          schema.ledgerHolds.id,
          settled.map((h) => h.id),
        ),
      );
  }

  private async markSettled(
    tx: Tx,
    holds: Array<{ id: string }>,
    status: 'released' | 'refunded',
    txnId: string | null,
  ) {
    await tx
      .update(schema.ledgerHolds)
      .set({ status, settleTransactionId: txnId, updatedAt: new Date() })
      .where(
        inArray(
          schema.ledgerHolds.id,
          holds.map((h) => h.id),
        ),
      );
  }

  /**
   * Fee and payout hold from the challenge's versioned fee schedule. The fee fails closed
   * when stakes are real (no fee rule, no settlement); the hold falls back to
   * DEFAULT_PAYOUT_HOLD_HOURS.
   */
  private async feeTermsFor(
    tx: Tx,
    matchId: string,
    holds: Array<{ amountMinor: number; currency: string }>,
  ): Promise<FeeTerms> {
    if (holds.every((h) => h.amountMinor === 0)) return { feeBps: 0, payoutHoldHours: 0 };
    const [row] = await tx
      .select({ params: schema.feeRules.params })
      .from(schema.matches)
      .innerJoin(schema.challenges, eq(schema.challenges.id, schema.matches.challengeId))
      .innerJoin(
        schema.feeRules,
        and(
          eq(schema.feeRules.version, schema.challenges.feeScheduleVersion),
          eq(schema.feeRules.currency, schema.challenges.currency),
        ),
      )
      .where(eq(schema.matches.id, matchId));
    const params = (row?.params ?? {}) as { feeBps?: unknown; payoutHoldHours?: unknown };
    if (typeof params.feeBps !== 'number') throw new Error(`No fee rule for match ${matchId}`);
    const hours = params.payoutHoldHours;
    const payoutHoldHours =
      typeof hours === 'number' && Number.isFinite(hours) && hours >= 0
        ? hours
        : DEFAULT_PAYOUT_HOLD_HOURS;
    return { feeBps: params.feeBps, payoutHoldHours };
  }

  // ---------------------------------------------------------------- webhooks (F13.2, Sprint 19)

  /**
   * A provider callback. Order matters: the adapter verifies the signature over the raw
   * body and translates the event; we store it (the (provider, event id) key makes a replay
   * a no-op), then apply it in the same transaction, so a crash between "stored" and
   * "applied" leaves nothing half-done. The stored outcome is 'applied' only when a ledger
   * posting references the event (reconciliation relies on it).
   */
  async receiveWebhook(
    providerName: string,
    rawBody: string,
    headers: CallbackHeaders,
  ): Promise<{ status: string }> {
    let provider: WalletProviderPort;
    try {
      provider = this.providers.byName(providerName);
    } catch {
      throw new NotFoundException();
    }
    const verified = provider.verifyCallback(rawBody, headers);

    return db.transaction(async (tx) => {
      const [stored] = await tx
        .insert(schema.providerWebhookEvents)
        .values({
          id: uuidv7(),
          provider: providerName,
          eventId: verified.eventId,
          eventType: verified.eventType,
          payload: verified.payload,
        })
        .onConflictDoNothing({
          target: [schema.providerWebhookEvents.provider, schema.providerWebhookEvents.eventId],
        })
        .returning({ id: schema.providerWebhookEvents.id });
      if (!stored) return { status: 'duplicate' };

      const outcome = await this.applyCallback(tx, providerName, verified);
      await tx
        .update(schema.providerWebhookEvents)
        .set({ processedAt: new Date(), outcome })
        .where(eq(schema.providerWebhookEvents.id, stored.id));
      return { status: outcome };
    });
  }

  private async applyCallback(
    tx: Tx,
    providerName: string,
    verified: VerifiedCallback,
  ): Promise<string> {
    const e = verified.event;
    switch (e.kind) {
      case 'deposit':
        return this.applyDeposit(tx, providerName, verified.eventId, e);
      case 'withdrawal_paid':
      case 'withdrawal_failed':
      case 'withdrawal_reversed':
        return this.withdrawals.applyProviderResult(tx, verified.eventId, e);
      case 'settlement':
        // Collections leave "waiting for settlement" for the provider wallet or our bank.
        await this.ledger.post(
          {
            idempotencyKey: `provider:${providerName}:${verified.eventId}`,
            kind: 'settlement',
            currency: e.currency,
            legs: settlementLegs(providerName, e.amountMinor, e.destination),
            reference: { type: 'provider_event', id: verified.eventId },
          },
          tx,
        );
        return 'applied';
      case 'ignored':
        return 'ignored';
    }
  }

  /**
   * Money arrived at the provider for a player. A deposit that names no known player is
   * stored as failed (reconciliation reports it) instead of being refused, because the
   * money has already moved and the provider would only resend it.
   */
  /**
   * Sprint 23: money that arrived for no known deposit account, assigned to a player by an
   * admin after checking the bank details. Credited exactly as the callback would have been
   * (same idempotency key and reference), so reconciliation then treats it as applied.
   */
  async assignUnmatchedDeposit(
    me: AuthedUser,
    webhookRowId: string,
    userId: string,
    note: string,
  ): Promise<{ status: string }> {
    if (me.role !== 'admin') throw new ForbiddenException('Admins only');
    return db.transaction(async (tx) => {
      const [row] = await tx
        .select()
        .from(schema.providerWebhookEvents)
        .where(eq(schema.providerWebhookEvents.id, webhookRowId))
        .for('update');
      if (!row) throw new NotFoundException();
      if (row.outcome !== 'failed: unmatched deposit') {
        throw new ConflictException('This callback is not an unmatched deposit.');
      }
      const event = this.providers.byName(row.provider).reparseCallback(row.payload);
      if (event.kind !== 'deposit') throw new ConflictException('This callback is not a deposit.');
      const [player] = await tx
        .select({ id: schema.users.id })
        .from(schema.users)
        .where(eq(schema.users.id, userId));
      if (!player) throw new NotFoundException('Player not found');
      const outcome = await this.applyDeposit(tx, row.provider, row.eventId, event, userId);
      await tx
        .update(schema.providerWebhookEvents)
        .set({ outcome, processedAt: new Date() })
        .where(eq(schema.providerWebhookEvents.id, row.id));
      await tx.insert(schema.auditLog).values({
        id: uuidv7(),
        actorId: me.sub,
        action: 'wallet.unmatched_deposit_assigned',
        objectType: 'provider_webhook_event',
        objectId: row.id,
        before: { outcome: row.outcome },
        after: { userId, amountMinor: event.amountMinor, currency: event.currency, note },
      });
      return { status: outcome };
    });
  }

  /**
   * Staging: credit a tester as if they had transferred into their deposit account. The
   * provider signs the same callback it would send and it goes through receiveWebhook, so
   * the real deposit path runs (matching, limits, ledger, notification). Test mode only:
   * a live provider refuses. Money never reaches the provider's sandbox wallet, so on
   * staging reconciliation reports the difference.
   */
  async simulateDeposit(
    me: AuthedUser,
    input: { userId: string; amountMinor: number; currency: string; note?: string },
  ): Promise<{ status: string; provider: string; reference: string }> {
    if (me.role !== 'admin') throw new ForbiddenException('Admins only');
    const [player] = await db
      .select({ state: schema.users.jurisdictionState })
      .from(schema.users)
      .where(eq(schema.users.id, input.userId));
    if (!player) throw new NotFoundException('Player not found');
    const provider = await this.providers.resolve(player.state);
    if (!provider.testMode) {
      throw new ConflictException({
        code: 'not_test_mode',
        message: 'Deposits can only be simulated while the wallet runs in test mode.',
      });
    }
    const [channel] = await db
      .select({ reference: schema.depositChannels.reference })
      .from(schema.depositChannels)
      .where(
        and(
          eq(schema.depositChannels.userId, input.userId),
          eq(schema.depositChannels.provider, provider.name),
          eq(schema.depositChannels.currency, input.currency),
        ),
      );
    if (!channel) {
      throw new ConflictException({
        code: 'no_deposit_account',
        message: 'This player has no deposit account yet. They open Wallet, then Add money, first.',
      });
    }
    const reference = uuidv7();
    const callback = provider.testDepositCallback?.({
      channelReference: channel.reference,
      currency: input.currency,
      amountMinor: input.amountMinor,
      reference,
    });
    if (!callback) {
      throw new ConflictException({
        code: 'simulation_unavailable',
        message: 'This provider has no webhook secret set, so it cannot sign a test deposit.',
      });
    }
    const result = await this.receiveWebhook(provider.name, callback.rawBody, callback.headers);
    await db.insert(schema.auditLog).values({
      id: uuidv7(),
      actorId: me.sub,
      action: 'wallet.deposit_simulated',
      objectType: 'user',
      objectId: input.userId,
      after: {
        provider: provider.name,
        amountMinor: input.amountMinor,
        currency: input.currency,
        reference,
        status: result.status,
        note: input.note ?? null,
      },
    });
    return { status: result.status, provider: provider.name, reference };
  }

  /** Sprint 23: callbacks for money nobody could be matched to, oldest first. */
  async unmatchedDeposits(me: AuthedUser) {
    if (me.role !== 'admin') throw new ForbiddenException('Admins only');
    const rows = await db
      .select()
      .from(schema.providerWebhookEvents)
      .where(eq(schema.providerWebhookEvents.outcome, 'failed: unmatched deposit'))
      .orderBy(schema.providerWebhookEvents.receivedAt)
      .limit(200);
    return rows.map((r) => {
      let event: ProviderCallback | null = null;
      try {
        event = this.providers.byName(r.provider).reparseCallback(r.payload);
      } catch {
        event = null;
      }
      return {
        id: r.id,
        provider: r.provider,
        eventId: r.eventId,
        receivedAt: r.receivedAt.toISOString(),
        amountMinor: event?.kind === 'deposit' ? event.amountMinor : null,
        currency: event?.kind === 'deposit' ? event.currency : null,
        channelReference: event?.kind === 'deposit' ? (event.channelReference ?? null) : null,
      };
    });
  }

  private async applyDeposit(
    tx: Tx,
    providerName: string,
    eventId: string,
    e: Extract<ProviderCallback, { kind: 'deposit' }>,
    assignTo?: string,
  ): Promise<string> {
    let userId = assignTo ?? e.userId ?? null;
    if (!userId && e.channelReference) {
      const [channel] = await tx
        .select({ userId: schema.depositChannels.userId })
        .from(schema.depositChannels)
        .where(
          and(
            eq(schema.depositChannels.provider, providerName),
            eq(schema.depositChannels.reference, e.channelReference),
          ),
        );
      userId = channel?.userId ?? null;
    }
    if (!userId) {
      this.logger.error(
        { event: 'wallet.deposit_unmatched', provider: providerName, eventId },
        'deposit for an unknown channel',
      );
      return 'failed: unmatched deposit';
    }
    // A provider that settles collections later holds this money outside its wallet until
    // its settlement callback; only then does it count toward the wallet balance.
    const into = this.providers.byName(providerName).settlesCollections
      ? 'provider_settlement'
      : 'provider_clearing';
    await this.ledger.post(
      {
        idempotencyKey: `provider:${providerName}:${eventId}`,
        kind: 'deposit',
        currency: e.currency,
        legs: depositLegs(providerName, userId, e.amountMinor, into),
        reference: { type: 'provider_event', id: eventId },
      },
      tx,
    );
    // Sprint 23: the player is credited the full amount they sent; what the provider kept
    // is a platform cost, booked so the provider accounts still equal what it holds.
    if (e.feeMinor && e.feeMinor > 0) {
      await this.ledger.post(
        {
          idempotencyKey: `provider-fee:${providerName}:${eventId}`,
          kind: 'provider_fee',
          currency: e.currency,
          legs: providerFeeLegs(providerName, e.feeMinor, into),
          reference: { type: 'provider_event', id: eventId },
        },
        tx,
      );
    }
    // Sprint 20: money that arrives past the player's own deposit limit cannot be refused
    // (it has already moved), so it is credited and flagged for the moderation team.
    const passed = (await this.depositSpend(userId, e.currency, new Date(), tx)).find(
      (l) => l.usedMinor > l.limitMinor,
    );
    if (passed) {
      this.logger.warn(
        { event: 'rg.deposit_over_limit', userId, eventId, period: passed.period },
        'deposit passed the player deposit limit',
      );
      await tx.insert(schema.auditLog).values({
        id: uuidv7(),
        actorId: null,
        action: 'rg.deposit_over_limit',
        objectType: 'user',
        objectId: userId,
        before: null,
        after: { eventId, amountMinor: e.amountMinor, currency: e.currency, ...passed },
      });
    }
    await tx.insert(schema.outboxEvents).values({
      id: uuidv7(),
      type: 'wallet.deposit_received',
      subjectId: userId,
      payload: { userId, amountMinor: e.amountMinor, currency: e.currency, eventId },
    });
    return 'applied';
  }
}

function toStake(h: { userId: string; amountMinor: number }): HeldStake {
  return { userId: h.userId, amountMinor: h.amountMinor };
}
