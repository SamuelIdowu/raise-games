import {
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  UnauthorizedException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { z } from 'zod';
import { db, schema } from '../db/client';
import type { Tx } from '../db/tx';
import { disputeRuledEventSchema } from '../disputes/dispute-events';
import { type HeldStake, winningsOf } from '../ledger/ledger.math';
import { LedgerService } from '../ledger/ledger.service';
import { getStanding } from '../moderation/standing';
import type { OutboxEvent } from '../realtime/outbox-relay';
import { FlagsService } from './flags.service';
import { ProviderRegistry } from './provider.registry';
import { type StakeDecision, type StakeRule, decideStake } from './stake-policy';
import { verifySignature } from './webhook-signature';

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
 * (`params.payoutHoldHours`). 72h matches the match-chat lock; the owner can set another
 * value per fee schedule version. A longer hold delays a payout, it never loses money.
 */
export const DEFAULT_PAYOUT_HOLD_HOURS = 72;

export const INSUFFICIENT_BALANCE = 'insufficient_balance';

const providerEventSchema = z.object({
  id: z.string().min(1).max(200),
  type: z.string().min(1).max(100),
  data: z.record(z.string(), z.unknown()),
});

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
    });
  }

  async assertStake(userId: string, stakeMinor: number, currency: string): Promise<void> {
    const d = await this.checkStake(userId, stakeMinor, currency);
    if (!d.ok)
      throw new ForbiddenException({ message: d.message, code: d.code, capMinor: d.capMinor });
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

  // ---------------------------------------------------------------- webhooks (F13.2)

  /**
   * A provider callback. Order matters: verify the signature over the raw body, store the
   * event (the (provider, event id) key makes a replay a no-op), then apply it in the same
   * transaction, so a crash between "stored" and "applied" leaves nothing half-done.
   */
  async receiveWebhook(
    providerName: string,
    rawBody: string,
    signature: string | undefined,
  ): Promise<{ status: 'applied' | 'ignored' | 'duplicate' }> {
    const secret = this.webhookSecret(providerName);
    const check = verifySignature(secret, rawBody, signature);
    if (!check.ok) throw new UnauthorizedException(`Invalid webhook signature (${check.reason})`);

    let parsed: z.infer<typeof providerEventSchema>;
    try {
      parsed = providerEventSchema.parse(JSON.parse(rawBody));
    } catch {
      throw new UnauthorizedException('Malformed webhook body');
    }
    const provider = this.providers.byName(providerName);

    return db.transaction(async (tx) => {
      const [stored] = await tx
        .insert(schema.providerWebhookEvents)
        .values({
          id: uuidv7(),
          provider: providerName,
          eventId: parsed.id,
          eventType: parsed.type,
          payload: parsed,
        })
        .onConflictDoNothing({
          target: [schema.providerWebhookEvents.provider, schema.providerWebhookEvents.eventId],
        })
        .returning({ id: schema.providerWebhookEvents.id });
      if (!stored) return { status: 'duplicate' as const };

      const outcome = await provider.applyCallback(parsed, tx);
      await tx
        .update(schema.providerWebhookEvents)
        .set({ processedAt: new Date(), outcome })
        .where(eq(schema.providerWebhookEvents.id, stored.id));
      return { status: outcome };
    });
  }

  /**
   * Only the mock exists in Stage 1. Its secret comes from the environment, and with no
   * secret the endpoint does not exist (404): production never sets it.
   */
  private webhookSecret(providerName: string): string {
    const secret =
      providerName === this.providers.mockProvider.name
        ? process.env.MOCK_PROVIDER_WEBHOOK_SECRET
        : undefined;
    if (!secret) throw new NotFoundException();
    return secret;
  }
}

function toStake(h: { userId: string; amountMinor: number }): HeldStake {
  return { userId: h.userId, amountMinor: h.amountMinor };
}
