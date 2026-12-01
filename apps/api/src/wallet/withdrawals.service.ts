import { createHmac } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { and, desc, eq, gte, inArray, isNull, lt, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import type { AuthedUser } from '../auth/jwt-auth.guard';
import { env } from '../config/env.instance';
import { db, schema } from '../db/client';
import type { Tx } from '../db/tx';
import {
  providerFeeLegs,
  withdrawalPaidLegs,
  withdrawalRequestLegs,
  withdrawalReturnLegs,
} from '../ledger/ledger.math';
import { LedgerService } from '../ledger/ledger.service';
import { getStanding } from '../moderation/standing';
import { cursorSchemas, decodeCursor, encodeCursor } from '../shared/cursor';
import { open, seal, secretBoxKey } from '../shared/secret-box';
import { ACTIVE_DISPUTE_STATUSES } from './payouts.service';
import { ProviderRegistry } from './provider.registry';
import { INSUFFICIENT_BALANCE } from './wallet-errors';
import type { DisburseResult, ProviderCallback } from './wallet-provider.port';
import {
  COUNTED_WITHDRAWAL_STATUSES,
  OPEN_WITHDRAWAL_STATUSES,
  REVIEW_REASON_COPY,
  type ReviewReason,
  type WithdrawalRule,
  type WithdrawalStatus,
  assessWithdrawal,
  canTransition,
  compareNames,
  limitWindows,
  pickWithdrawalRule,
} from './withdrawals.rules';

/** Cooling-off for a new bank account when no withdrawal rule says otherwise. */
const DEFAULT_DESTINATION_COOLDOWN_HOURS = 24;
const MAX_DESTINATIONS = 5;

type WithdrawalRow = typeof schema.withdrawals.$inferSelect;
type DestinationRow = typeof schema.payoutDestinations.$inferSelect;

export interface DestinationDto {
  id: string;
  bankCode: string;
  bankName: string | null;
  accountLast4: string;
  accountName: string;
  nameMatch: string;
  usableAfter: string;
  createdAt: string;
}

export interface WithdrawalDto {
  id: string;
  status: WithdrawalStatus;
  currency: string;
  amountMinor: number;
  destination: { id: string; bankName: string | null; accountLast4: string };
  failureReason: string | null;
  createdAt: string;
  paidAt: string | null;
}

/**
 * Sprint 19: payout destinations and withdrawals (ADR 0006 "Withdrawal").
 *
 * - Every transition is checked against `canTransition`, writes an audit line, and emits a
 *   `withdrawal.updated` outbox event (notifications).
 * - Money moves available → withdrawing at request (refused if the balance is short),
 *   withdrawing → provider clearing when paid, and back to available on reject or give-up.
 * - Rules and limits are data (`withdrawal_limit_rules`); a request is assessed while the
 *   player's row is locked, so parallel requests cannot pass a daily limit together.
 * - Provider calls run outside transactions; the withdrawal id is the provider reference,
 *   so a retry after a timeout cannot pay twice.
 */
@Injectable()
export class WithdrawalsService {
  private readonly logger = new Logger(WithdrawalsService.name);

  constructor(
    private readonly providers: ProviderRegistry,
    private readonly ledger: LedgerService,
  ) {}

  // ---------------------------------------------------------------- destinations

  async listDestinations(userId: string): Promise<DestinationDto[]> {
    const rows = await db
      .select()
      .from(schema.payoutDestinations)
      .where(
        and(
          eq(schema.payoutDestinations.userId, userId),
          isNull(schema.payoutDestinations.removedAt),
        ),
      )
      .orderBy(desc(schema.payoutDestinations.createdAt));
    return rows.map(toDestinationDto);
  }

  /** Name enquiry through the provider, then save (encrypted) with a cooling-off period. */
  async addDestination(
    userId: string,
    input: { bankCode: string; accountNumber: string },
  ): Promise<DestinationDto> {
    const [u] = await db
      .select({
        state: schema.users.jurisdictionState,
        tier: schema.users.identityTier,
        verifiedName: schema.users.verifiedName,
      })
      .from(schema.users)
      .where(eq(schema.users.id, userId));
    if (!u) throw new NotFoundException();
    const fingerprint = fingerprintOf(input.bankCode, input.accountNumber);
    const existing = await db
      .select()
      .from(schema.payoutDestinations)
      .where(
        and(
          eq(schema.payoutDestinations.userId, userId),
          isNull(schema.payoutDestinations.removedAt),
        ),
      );
    const same = existing.find(
      (d) => d.bankCode === input.bankCode && d.accountFingerprint === fingerprint,
    );
    if (same) return toDestinationDto(same);
    if (existing.length >= MAX_DESTINATIONS) {
      throw new ConflictException(`You can save up to ${MAX_DESTINATIONS} bank accounts.`);
    }

    const provider = await this.providers.resolve(u.state);
    const resolved = await provider.resolveBankAccount(input);
    const rules = await this.activeRules('NGN');
    const cooldown =
      pickWithdrawalRule(rules, u.tier, 'NGN')?.destinationCooldownHours ??
      DEFAULT_DESTINATION_COOLDOWN_HOURS;
    const now = new Date();
    const row = {
      id: uuidv7(),
      userId,
      provider: provider.name,
      bankCode: input.bankCode,
      bankName: resolved.bankName,
      accountNumberEnc: seal(secretBoxKey(env), input.accountNumber),
      accountFingerprint: fingerprint,
      accountLast4: input.accountNumber.slice(-4),
      accountName: resolved.accountName,
      nameMatch: compareNames(resolved.accountName, u.verifiedName),
      usableAfter: new Date(now.getTime() + cooldown * 3_600_000),
      createdAt: now,
    };
    const [saved] = await db.transaction(async (tx) => {
      const inserted = await tx
        .insert(schema.payoutDestinations)
        .values(row)
        .onConflictDoNothing()
        .returning();
      if (inserted[0]) {
        await audit(tx, userId, 'wallet.destination_added', 'payout_destination', row.id, null, {
          bankCode: row.bankCode,
          accountLast4: row.accountLast4,
          nameMatch: row.nameMatch,
        });
      }
      return inserted;
    });
    if (saved) return toDestinationDto(saved);
    // Lost a race with the same account: return the one that won.
    const [winner] = await db
      .select()
      .from(schema.payoutDestinations)
      .where(
        and(
          eq(schema.payoutDestinations.userId, userId),
          eq(schema.payoutDestinations.accountFingerprint, fingerprint),
          isNull(schema.payoutDestinations.removedAt),
        ),
      );
    return toDestinationDto(winner!);
  }

  async removeDestination(userId: string, destinationId: string): Promise<void> {
    await db.transaction(async (tx) => {
      const [d] = await tx
        .select()
        .from(schema.payoutDestinations)
        .where(
          and(
            eq(schema.payoutDestinations.id, destinationId),
            eq(schema.payoutDestinations.userId, userId),
          ),
        )
        .for('update');
      if (!d) throw new NotFoundException();
      if (d.removedAt) return;
      const [busy] = await tx
        .select({ id: schema.withdrawals.id })
        .from(schema.withdrawals)
        .where(
          and(
            eq(schema.withdrawals.destinationId, destinationId),
            inArray(schema.withdrawals.status, [...OPEN_WITHDRAWAL_STATUSES]),
          ),
        )
        .limit(1);
      if (busy) throw new ConflictException('A withdrawal to this account is still in progress.');
      await tx
        .update(schema.payoutDestinations)
        .set({ removedAt: new Date() })
        .where(eq(schema.payoutDestinations.id, destinationId));
      await audit(tx, userId, 'wallet.destination_removed', 'payout_destination', d.id, null, null);
    });
  }

  // ---------------------------------------------------------------- player requests

  async listMine(
    userId: string,
    opts: { cursor?: string; limit: number },
  ): Promise<{ items: WithdrawalDto[]; nextCursor: string | null }> {
    const cursor = decodeCursor(opts.cursor, cursorSchemas.id);
    const rows = await db
      .select({ w: schema.withdrawals, d: schema.payoutDestinations })
      .from(schema.withdrawals)
      .innerJoin(
        schema.payoutDestinations,
        eq(schema.payoutDestinations.id, schema.withdrawals.destinationId),
      )
      .where(
        and(
          eq(schema.withdrawals.userId, userId),
          cursor ? lt(schema.withdrawals.id, cursor.id) : undefined,
        ),
      )
      .orderBy(desc(schema.withdrawals.id))
      .limit(opts.limit + 1);
    const page = rows.slice(0, opts.limit);
    const last = page[page.length - 1];
    return {
      items: page.map((r) => toWithdrawalDto(r.w, r.d)),
      nextCursor: rows.length > opts.limit && last ? encodeCursor({ id: last.w.id }) : null,
    };
  }

  /**
   * A player asks to withdraw. Idempotent on (player, key). Assessed under a lock on the
   * player's row; the money leaves the available balance in the same transaction. Small,
   * clean requests are sent to the provider at once; the rest wait for a moderator.
   */
  async request(
    userId: string,
    input: { destinationId: string; amountMinor: number; currency: string; idempotencyKey: string },
  ): Promise<WithdrawalDto> {
    const prior = await this.byKey(userId, input.idempotencyKey);
    if (prior) return prior;

    // Signals that need their own queries are read before the transaction.
    const standing = await getStanding(userId);
    const openDispute = await this.hasOpenDispute(userId);
    const rules = await this.activeRules(input.currency);

    const id = uuidv7();
    let status: WithdrawalStatus;
    try {
      status = await db.transaction(async (tx) => {
        const [u] = await tx
          .select({ tier: schema.users.identityTier })
          .from(schema.users)
          .where(eq(schema.users.id, userId))
          .for('update');
        if (!u) throw new NotFoundException();
        const [d] = await tx
          .select()
          .from(schema.payoutDestinations)
          .where(
            and(
              eq(schema.payoutDestinations.id, input.destinationId),
              eq(schema.payoutDestinations.userId, userId),
              isNull(schema.payoutDestinations.removedAt),
            ),
          );
        if (!d) throw new NotFoundException('Bank account not found');

        const now = new Date();
        const { dayStart, monthStart } = limitWindows(now);
        const [day, month] = await Promise.all([
          this.usedSince(tx, userId, input.currency, dayStart),
          this.usedSince(tx, userId, input.currency, monthStart),
        ]);
        const decision = assessWithdrawal({
          amountMinor: input.amountMinor,
          tier: u.tier,
          rule: pickWithdrawalRule(rules, u.tier, input.currency),
          usedTodayMinor: day,
          usedThisMonthMinor: month,
          destination: { usableAfter: d.usableAfter, nameMatch: d.nameMatch as never },
          signals: {
            openDispute,
            activeSanction: Boolean(standing.sanction),
            fraudLimited: standing.autoLimit.limited,
          },
          now,
        });
        if (!decision.ok) {
          throw new ForbiddenException({ code: decision.code, message: decision.message });
        }

        const next: WithdrawalStatus = decision.reviewReasons.length > 0 ? 'review' : 'approved';
        await tx.insert(schema.withdrawals).values({
          id,
          userId,
          destinationId: d.id,
          provider: d.provider,
          currency: input.currency,
          amountMinor: input.amountMinor,
          status: next,
          reviewReasons: decision.reviewReasons,
          needsSecondApprover: decision.needsSecondApprover,
          idempotencyKey: input.idempotencyKey,
          createdAt: now,
          updatedAt: now,
        });
        const posted = await this.postOrShort(tx, {
          idempotencyKey: `withdrawal:${id}:request`,
          kind: 'withdrawal_request',
          currency: input.currency,
          legs: withdrawalRequestLegs(userId, input.amountMinor),
          reference: { type: 'withdrawal', id },
        });
        await tx
          .update(schema.withdrawals)
          .set({ requestTransactionId: posted })
          .where(eq(schema.withdrawals.id, id));
        await audit(tx, userId, 'withdrawal.requested', 'withdrawal', id, null, {
          amountMinor: input.amountMinor,
          currency: input.currency,
          status: next,
          reviewReasons: decision.reviewReasons,
        });
        await emit(tx, id, userId, next);
        return next;
      });
    } catch (error) {
      // A concurrent retry with the same key won the unique index.
      if (isUniqueViolation(error)) {
        const again = await this.byKey(userId, input.idempotencyKey);
        if (again) return again;
      }
      throw error;
    }

    if (status === 'approved') await this.dispatch(id);
    return (await this.dtoById(id))!;
  }

  // ---------------------------------------------------------------- sending to the provider

  /**
   * approved → processing, then call the provider. Safe to call repeatedly (the dispatch
   * job sweeps approved rows): only the caller that moves the row to processing sends it.
   */
  async dispatch(withdrawalId: string): Promise<void> {
    const claimed = await db.transaction(async (tx) => {
      const [w] = await tx
        .select()
        .from(schema.withdrawals)
        .where(eq(schema.withdrawals.id, withdrawalId))
        .for('update', { skipLocked: true });
      if (!w || w.status !== 'approved') return null;
      await this.move(tx, w, 'processing', null, { attempts: w.attempts + 1 });
      const [d] = await tx
        .select()
        .from(schema.payoutDestinations)
        .where(eq(schema.payoutDestinations.id, w.destinationId));
      return { w, d: d! };
    });
    if (!claimed) return;
    const { w, d } = claimed;

    let result: Awaited<ReturnType<ReturnType<ProviderRegistry['byName']>['disburse']>>;
    try {
      result = await this.providers.byName(w.provider).disburse({
        reference: w.id,
        currency: w.currency,
        amountMinor: w.amountMinor,
        bankCode: d.bankCode,
        accountNumber: open(secretBoxKey(env), d.accountNumberEnc),
        accountName: d.accountName,
        narration: 'RAISE withdrawal',
      });
    } catch (error) {
      // Unknown outcome (timeout, network): stay in processing; the provider's callback or
      // reconciliation settles it. Never mark failed here, or a retry could pay twice.
      this.logger.error(
        { event: 'withdrawal.disburse_error', withdrawalId: w.id },
        `disburse ${w.id} failed: ${(error as Error).message}`,
      );
      return;
    }

    await db.transaction(async (tx) => {
      const [row] = await tx
        .select()
        .from(schema.withdrawals)
        .where(eq(schema.withdrawals.id, w.id))
        .for('update');
      if (!row || row.status !== 'processing') return; // a callback got there first
      await this.applyDisburseResult(tx, row, result);
    });
  }

  /** What the provider said about a transfer in processing: paid, failed, or still going. */
  private async applyDisburseResult(tx: Tx, row: WithdrawalRow, result: DisburseResult) {
    if (result.status === 'failed') {
      await this.move(tx, row, 'failed', null, {
        failureReason: result.reason,
        providerReference: result.providerReference ?? row.providerReference,
      });
    } else if (result.status === 'paid') {
      await this.markPaid(
        tx,
        row,
        { type: 'withdrawal', id: row.id },
        result.providerReference,
        result.feeMinor,
      );
    } else {
      const awaiting = result.awaitingAuthorization ?? false;
      const unchanged =
        result.providerReference === row.providerReference &&
        awaiting === row.awaitingAuthorization &&
        (result.feeMinor === undefined || result.feeMinor === row.providerFeeMinor);
      // The status sweep picks rows by updatedAt; do not push them back for nothing.
      if (unchanged) return;
      await tx
        .update(schema.withdrawals)
        .set({
          providerReference: result.providerReference,
          ...(result.feeMinor !== undefined ? { providerFeeMinor: result.feeMinor } : {}),
          awaitingAuthorization: awaiting,
          updatedAt: new Date(),
        })
        .where(eq(schema.withdrawals.id, row.id));
      if (awaiting && !row.awaitingAuthorization) {
        // Ops alert: the transfer is held for a code; an admin must enter it.
        this.logger.warn(
          { event: 'withdrawal.awaiting_authorization', withdrawalId: row.id },
          'provider holds this withdrawal for its one-time code',
        );
      }
    }
  }

  /** Sweep for approved withdrawals nobody sent (a crash between approve and dispatch). */
  async dispatchApproved(limit = 50): Promise<number> {
    const rows = await db
      .select({ id: schema.withdrawals.id })
      .from(schema.withdrawals)
      .where(
        and(
          eq(schema.withdrawals.status, 'approved'),
          lt(schema.withdrawals.updatedAt, new Date(Date.now() - 60_000)),
        ),
      )
      .limit(limit);
    for (const r of rows) await this.dispatch(r.id);
    return rows.length;
  }

  /**
   * A verified provider callback about a withdrawal, inside the webhook's transaction.
   * Returns the outcome stored on the webhook row ('applied' only when it posted).
   */
  async applyProviderResult(
    tx: Tx,
    eventId: string,
    event: Extract<
      ProviderCallback,
      { kind: 'withdrawal_paid' | 'withdrawal_failed' | 'withdrawal_reversed' }
    >,
  ): Promise<string> {
    const [w] = await tx
      .select()
      .from(schema.withdrawals)
      .where(eq(schema.withdrawals.id, event.withdrawalId))
      .for('update');
    if (!w) {
      this.logger.error({ event: 'withdrawal.unknown_callback', eventId }, 'unknown withdrawal');
      return 'failed: unknown withdrawal';
    }
    if (event.kind === 'withdrawal_paid') {
      if (w.status === 'paid') return 'recorded';
      // A late "paid" after we marked it failed still means the money left: book it.
      if (w.status !== 'processing' && w.status !== 'failed') {
        this.logger.error(
          { event: 'withdrawal.paid_unexpected', withdrawalId: w.id, status: w.status },
          'provider paid a withdrawal that is not in flight',
        );
        return `failed: paid while ${w.status}`;
      }
      await this.markPaid(
        tx,
        w,
        { type: 'provider_event', id: eventId },
        event.providerReference,
        event.feeMinor,
      );
      return 'applied';
    }
    if (event.kind === 'withdrawal_reversed' && w.status === 'paid') {
      // The money came back to the platform wallet after it was paid: give it back to
      // the player (clearing → available) and mark the withdrawal returned.
      const posted = await this.ledger.post(
        {
          idempotencyKey: `withdrawal:${w.id}:reversed`,
          kind: 'withdrawal_return',
          currency: w.currency,
          legs: [
            {
              account: { type: 'provider_clearing', owner: w.provider },
              amountMinor: -w.amountMinor,
            },
            { account: { type: 'user_available', owner: w.userId }, amountMinor: w.amountMinor },
          ],
          reference: { type: 'provider_event', id: eventId },
        },
        tx,
      );
      await this.move(tx, w, 'reversed', null, {
        failureReason: event.reason,
        settleTransactionId: posted.id,
      });
      return 'applied';
    }
    if (w.status !== 'processing') return 'recorded';
    await this.move(tx, w, 'failed', null, { failureReason: event.reason });
    return 'recorded';
  }

  /**
   * Sprint 22: ask the provider about withdrawals stuck in processing (a lost callback, or
   * a timeout when sending). Settles them exactly as the callback would have.
   */
  async reconcileProcessing(olderThanMs = 30 * 60_000, limit = 50): Promise<number> {
    const rows = await db
      .select({ id: schema.withdrawals.id, provider: schema.withdrawals.provider })
      .from(schema.withdrawals)
      .where(
        and(
          eq(schema.withdrawals.status, 'processing'),
          lt(schema.withdrawals.updatedAt, new Date(Date.now() - olderThanMs)),
        ),
      )
      .limit(limit);
    let settled = 0;
    for (const r of rows) {
      let result: Awaited<ReturnType<ReturnType<ProviderRegistry['byName']>['disbursementStatus']>>;
      try {
        result = await this.providers.byName(r.provider).disbursementStatus(r.id);
      } catch (error) {
        this.logger.error(
          { event: 'withdrawal.status_error', withdrawalId: r.id },
          `status lookup failed: ${(error as Error).message}`,
        );
        continue;
      }
      if (result.status === 'unknown') continue;
      const known = result;
      await db.transaction(async (tx) => {
        const [w] = await tx
          .select()
          .from(schema.withdrawals)
          .where(eq(schema.withdrawals.id, r.id))
          .for('update');
        if (!w || w.status !== 'processing') return;
        // Still in progress: record whether it waits for a code, so admins see it.
        await this.applyDisburseResult(tx, w, known);
        if (known.status !== 'processing') settled++;
      });
    }
    return settled;
  }

  // ---------------------------------------------------------------- moderator decisions

  /**
   * Approve from review. Above the second-approver threshold the first approval is only
   * recorded; a different admin must approve again. Nobody approves their own withdrawal.
   */
  async approve(me: AuthedUser, withdrawalId: string, note?: string): Promise<WithdrawalDto> {
    assertAdmin(me);
    const sendNow = await db.transaction(async (tx) => {
      const w = await this.lockForDecision(tx, me, withdrawalId, 'review');
      if (w.needsSecondApprover && !w.approvedById) {
        await tx
          .update(schema.withdrawals)
          .set({ approvedById: me.sub, decisionNote: note ?? null, updatedAt: new Date() })
          .where(eq(schema.withdrawals.id, w.id));
        await audit(tx, me.sub, 'withdrawal.first_approval', 'withdrawal', w.id, null, { note });
        return false;
      }
      if (w.needsSecondApprover && w.approvedById === me.sub) {
        throw new ForbiddenException('A second admin must approve this withdrawal.');
      }
      await this.move(tx, w, 'approved', me.sub, {
        ...(w.approvedById ? { secondApprovedById: me.sub } : { approvedById: me.sub }),
        decisionNote: note ?? w.decisionNote,
      });
      return true;
    });
    if (sendNow) await this.dispatch(withdrawalId);
    return (await this.dtoById(withdrawalId))!;
  }

  /** Reject from review: the money goes back to the player's available balance. */
  async reject(me: AuthedUser, withdrawalId: string, reason: string): Promise<WithdrawalDto> {
    assertAdmin(me);
    await db.transaction(async (tx) => {
      const w = await this.lockForDecision(tx, me, withdrawalId, 'review');
      const txn = await this.returnFunds(tx, w);
      await this.move(tx, w, 'rejected', me.sub, {
        decisionNote: reason,
        settleTransactionId: txn,
      });
    });
    return (await this.dtoById(withdrawalId))!;
  }

  /** failed → approved: send again with the same reference. */
  async retry(me: AuthedUser, withdrawalId: string): Promise<WithdrawalDto> {
    assertAdmin(me);
    await db.transaction(async (tx) => {
      const w = await this.lockForDecision(tx, me, withdrawalId, 'failed');
      await this.move(tx, w, 'approved', me.sub, { failureReason: null });
    });
    await this.dispatch(withdrawalId);
    return (await this.dtoById(withdrawalId))!;
  }

  /**
   * failed → reversed: stop trying and give the money back. The provider is asked first: a
   * transfer it reports as paid is booked as paid (a late success would otherwise pay the
   * player twice), and one it still shows in progress, or cannot answer about, is refused.
   */
  async giveUp(me: AuthedUser, withdrawalId: string, reason: string): Promise<WithdrawalDto> {
    assertAdmin(me);
    const [pre] = await db
      .select({ status: schema.withdrawals.status, provider: schema.withdrawals.provider })
      .from(schema.withdrawals)
      .where(eq(schema.withdrawals.id, withdrawalId));
    if (!pre) throw new NotFoundException();
    if (pre.status !== 'failed') {
      throw new ConflictException(`This withdrawal is ${pre.status}, not failed.`);
    }

    // Network call outside the transaction, like every provider call.
    let outcome: Awaited<ReturnType<ReturnType<ProviderRegistry['byName']>['disbursementStatus']>>;
    try {
      outcome = await this.providers.byName(pre.provider).disbursementStatus(withdrawalId);
    } catch (error) {
      this.logger.error(
        { event: 'withdrawal.status_error', withdrawalId },
        `status lookup before give-up failed: ${(error as Error).message}`,
      );
      throw new ConflictException(
        'We could not confirm with the payment provider that this transfer failed. Try again later.',
      );
    }
    if (outcome.status === 'processing') {
      throw new ConflictException(
        'The payment provider still shows this transfer in progress. Wait for it to finish.',
      );
    }

    await db.transaction(async (tx) => {
      const w = await this.lockForDecision(tx, me, withdrawalId, 'failed');
      if (outcome.status === 'paid') {
        // The money did leave: book it, never return it as well.
        this.logger.warn(
          { event: 'withdrawal.paid_before_give_up', withdrawalId },
          'provider reports a failed withdrawal as paid; booked as paid instead of returned',
        );
        await this.markPaid(
          tx,
          w,
          { type: 'withdrawal', id: w.id },
          outcome.providerReference,
          outcome.feeMinor,
        );
        return;
      }
      // 'failed', or 'unknown' (the provider never received it): safe to return.
      const txn = await this.returnFunds(tx, w);
      await this.move(tx, w, 'reversed', me.sub, {
        decisionNote: reason,
        settleTransactionId: txn,
      });
    });
    return (await this.dtoById(withdrawalId))!;
  }

  /**
   * Two-factor approval: an admin enters the one-time code the provider emailed for a
   * transfer it holds. Nobody authorizes their own withdrawal. A refused code changes
   * nothing (400; try again or resend). No answer leaves the withdrawal in processing for
   * the status sweep, since the code may have been accepted.
   */
  async authorize(me: AuthedUser, withdrawalId: string, code: string): Promise<WithdrawalDto> {
    assertAdmin(me);
    const w = await this.awaitingCode(me, withdrawalId);
    let result: DisburseResult;
    try {
      result = await this.providers.byName(w.provider).authorizeDisbursement(w.id, code);
    } catch (error) {
      if (error instanceof BadRequestException) throw error;
      this.logger.error(
        { event: 'withdrawal.authorize_error', withdrawalId },
        `authorize ${withdrawalId} failed: ${(error as Error).message}`,
      );
      throw new ServiceUnavailableException(
        'No answer from the payment provider. The code may have gone through; the transfer is checked again automatically.',
      );
    }
    await db.transaction(async (tx) => {
      const [row] = await tx
        .select()
        .from(schema.withdrawals)
        .where(eq(schema.withdrawals.id, withdrawalId))
        .for('update');
      if (!row || row.status !== 'processing') return; // a callback got there first
      await audit(tx, me.sub, 'withdrawal.authorized', 'withdrawal', row.id, null, {
        providerStatus: result.status,
      });
      // Accepted: the transfer no longer waits for a code, whatever the provider reports.
      await this.applyDisburseResult(
        tx,
        row,
        result.status === 'processing' ? { ...result, awaitingAuthorization: false } : result,
      );
    });
    return (await this.dtoById(withdrawalId))!;
  }

  /** Ask the provider to email the transfer's one-time code again. */
  async resendCode(me: AuthedUser, withdrawalId: string): Promise<void> {
    assertAdmin(me);
    const w = await this.awaitingCode(me, withdrawalId);
    await this.providers.byName(w.provider).resendDisbursementCode(w.id);
    await audit(db, me.sub, 'withdrawal.code_resent', 'withdrawal', w.id, null, null);
  }

  private async awaitingCode(me: AuthedUser, withdrawalId: string): Promise<WithdrawalRow> {
    const [w] = await db
      .select()
      .from(schema.withdrawals)
      .where(eq(schema.withdrawals.id, withdrawalId));
    if (!w) throw new NotFoundException();
    if (w.userId === me.sub) {
      throw new ForbiddenException('You cannot authorize your own withdrawal.');
    }
    if (w.status !== 'processing' || !w.awaitingAuthorization) {
      throw new ConflictException('This withdrawal is not waiting for a code.');
    }
    return w;
  }

  /** Admin queue, oldest first within a status (first come, first served). */
  async queue(
    me: AuthedUser,
    opts: { status: WithdrawalStatus; cursor?: string; limit: number },
  ): Promise<{
    items: Array<
      WithdrawalDto & { userId: string; reviewReasons: string[]; awaitingAuthorization: boolean }
    >;
    nextCursor: string | null;
  }> {
    assertAdmin(me);
    const cursor = decodeCursor(opts.cursor, cursorSchemas.id);
    const rows = await db
      .select({ w: schema.withdrawals, d: schema.payoutDestinations })
      .from(schema.withdrawals)
      .innerJoin(
        schema.payoutDestinations,
        eq(schema.payoutDestinations.id, schema.withdrawals.destinationId),
      )
      .where(
        and(
          eq(schema.withdrawals.status, opts.status),
          cursor ? sql`${schema.withdrawals.id} > ${cursor.id}` : undefined,
        ),
      )
      .orderBy(schema.withdrawals.id)
      .limit(opts.limit + 1);
    const page = rows.slice(0, opts.limit);
    const last = page[page.length - 1];
    return {
      items: page.map((r) => ({
        ...toWithdrawalDto(r.w, r.d),
        userId: r.w.userId,
        reviewReasons: reasonsOf(r.w),
        awaitingAuthorization: r.w.awaitingAuthorization,
      })),
      nextCursor: rows.length > opts.limit && last ? encodeCursor({ id: last.w.id }) : null,
    };
  }

  /** Everything the ADR 0006 review checklist needs, on one screen. */
  async detail(me: AuthedUser, withdrawalId: string) {
    assertAdmin(me);
    const [r] = await db
      .select({ w: schema.withdrawals, d: schema.payoutDestinations, u: schema.users })
      .from(schema.withdrawals)
      .innerJoin(
        schema.payoutDestinations,
        eq(schema.payoutDestinations.id, schema.withdrawals.destinationId),
      )
      .innerJoin(schema.users, eq(schema.users.id, schema.withdrawals.userId))
      .where(eq(schema.withdrawals.id, withdrawalId));
    if (!r) throw new NotFoundException();
    const { dayStart, monthStart } = limitWindows(new Date());
    const [standing, openDispute, day, month, rules] = await Promise.all([
      getStanding(r.u.id),
      this.hasOpenDispute(r.u.id),
      this.usedSince(db, r.u.id, r.w.currency, dayStart),
      this.usedSince(db, r.u.id, r.w.currency, monthStart),
      this.activeRules(r.w.currency),
    ]);
    const rule = pickWithdrawalRule(rules, r.u.identityTier, r.w.currency);
    return {
      ...toWithdrawalDto(r.w, r.d),
      reviewReasons: reasonsOf(r.w).map((code) => ({
        code,
        label: REVIEW_REASON_COPY[code as ReviewReason] ?? code,
      })),
      needsSecondApprover: r.w.needsSecondApprover,
      approvedById: r.w.approvedById,
      secondApprovedById: r.w.secondApprovedById,
      decidedById: r.w.decidedById,
      decisionNote: r.w.decisionNote,
      attempts: r.w.attempts,
      providerReference: r.w.providerReference,
      awaitingAuthorization: r.w.awaitingAuthorization,
      player: {
        id: r.u.id,
        displayName: r.u.displayName,
        identityTier: r.u.identityTier,
        kycStatus: r.u.kycStatus,
        ageVerificationStatus: r.u.ageVerificationStatus,
        verifiedName: r.u.verifiedName,
      },
      bankAccount: {
        bankCode: r.d.bankCode,
        bankName: r.d.bankName,
        accountLast4: r.d.accountLast4,
        accountName: r.d.accountName,
        nameMatch: r.d.nameMatch,
        addedAt: r.d.createdAt.toISOString(),
      },
      checks: {
        openDispute,
        sanction: standing.sanction,
        fraudLimited: standing.autoLimit.limited,
        usedTodayMinor: day,
        usedThisMonthMinor: month,
        limits: rule,
      },
    };
  }

  // ---------------------------------------------------------------- internals

  private async lockForDecision(
    tx: Tx,
    me: AuthedUser,
    withdrawalId: string,
    expected: WithdrawalStatus,
  ): Promise<WithdrawalRow> {
    const [w] = await tx
      .select()
      .from(schema.withdrawals)
      .where(eq(schema.withdrawals.id, withdrawalId))
      .for('update');
    if (!w) throw new NotFoundException();
    if (w.userId === me.sub) throw new ForbiddenException('You cannot decide your own withdrawal.');
    if (w.status !== expected) {
      throw new ConflictException(`This withdrawal is ${w.status}, not ${expected}.`);
    }
    return w;
  }

  /** One state change: checked, written, audited and announced. */
  private async move(
    tx: Tx,
    w: WithdrawalRow,
    to: WithdrawalStatus,
    actorId: string | null,
    extra: Partial<typeof schema.withdrawals.$inferInsert> = {},
  ): Promise<void> {
    const from = w.status as WithdrawalStatus;
    if (!canTransition(from, to)) {
      throw new ConflictException(`A withdrawal cannot go from ${from} to ${to}.`);
    }
    await tx
      .update(schema.withdrawals)
      .set({
        ...extra,
        status: to,
        ...(actorId ? { decidedById: actorId } : {}),
        // Only a transfer in processing can wait for the provider's one-time code.
        ...(to !== 'processing' ? { awaitingAuthorization: false } : {}),
        updatedAt: new Date(),
      })
      .where(eq(schema.withdrawals.id, w.id));
    await audit(
      tx,
      actorId,
      `withdrawal.${to}`,
      'withdrawal',
      w.id,
      { status: from },
      {
        status: to,
        ...pickAuditFields(extra),
      },
    );
    await emit(tx, w.id, w.userId, to);
  }

  private async markPaid(
    tx: Tx,
    w: WithdrawalRow,
    reference: { type: string; id: string },
    providerReference?: string | null,
    feeMinor?: number,
  ) {
    const posted = await this.ledger.post(
      {
        idempotencyKey: `withdrawal:${w.id}:paid`,
        kind: 'withdrawal',
        currency: w.currency,
        legs: withdrawalPaidLegs(w.userId, w.provider, w.amountMinor),
        reference,
      },
      tx,
    );
    // failed → paid is not a normal move; a late provider "paid" is the one exception.
    const via = w.status === 'failed' ? { ...w, status: 'processing' } : w;
    // Sprint 23: the provider's transfer fee is a platform cost, booked once with the payment.
    const fee = feeMinor ?? w.providerFeeMinor ?? 0;
    if (fee > 0) {
      await this.ledger.post(
        {
          idempotencyKey: `provider-fee:withdrawal:${w.id}`,
          kind: 'provider_fee',
          currency: w.currency,
          legs: providerFeeLegs(w.provider, fee),
          reference: { type: 'withdrawal', id: w.id },
        },
        tx,
      );
    }
    await this.move(tx, via, 'paid', null, {
      settleTransactionId: posted.id,
      paidAt: new Date(),
      providerFeeMinor: fee > 0 ? fee : w.providerFeeMinor,
      ...(providerReference ? { providerReference } : {}),
    });
  }

  private async returnFunds(tx: Tx, w: WithdrawalRow): Promise<string> {
    const posted = await this.ledger.post(
      {
        idempotencyKey: `withdrawal:${w.id}:return`,
        kind: 'withdrawal_return',
        currency: w.currency,
        legs: withdrawalReturnLegs(w.userId, w.amountMinor),
        reference: { type: 'withdrawal', id: w.id },
      },
      tx,
    );
    return posted.id;
  }

  private async postOrShort(tx: Tx, req: Parameters<LedgerService['post']>[0]): Promise<string> {
    try {
      return (await this.ledger.post(req, tx)).id;
    } catch (error) {
      if (
        error instanceof UnprocessableEntityException &&
        /insufficient funds/i.test(error.message)
      ) {
        throw new ConflictException({
          code: INSUFFICIENT_BALANCE,
          message: 'Your available balance does not cover this withdrawal.',
        });
      }
      throw error;
    }
  }

  private async activeRules(currency: string): Promise<WithdrawalRule[]> {
    const rows = await db
      .select()
      .from(schema.withdrawalLimitRules)
      .where(
        and(
          eq(schema.withdrawalLimitRules.active, true),
          eq(schema.withdrawalLimitRules.currency, currency),
        ),
      );
    return rows.map((r) => ({
      scope: r.scope as WithdrawalRule['scope'],
      key: r.key,
      currency: r.currency,
      minMinor: r.minMinor,
      maxPerRequestMinor: r.maxPerRequestMinor,
      dailyMaxMinor: r.dailyMaxMinor,
      monthlyMaxMinor: r.monthlyMaxMinor,
      reviewThresholdMinor: r.reviewThresholdMinor,
      secondApproverThresholdMinor: r.secondApproverThresholdMinor,
      destinationCooldownHours: r.destinationCooldownHours,
    }));
  }

  private async usedSince(
    tx: Tx | typeof db,
    userId: string,
    currency: string,
    since: Date,
  ): Promise<number> {
    const [row] = await tx
      .select({ total: sql<string>`coalesce(sum(${schema.withdrawals.amountMinor}), 0)::text` })
      .from(schema.withdrawals)
      .where(
        and(
          eq(schema.withdrawals.userId, userId),
          eq(schema.withdrawals.currency, currency),
          inArray(schema.withdrawals.status, [...COUNTED_WITHDRAWAL_STATUSES]),
          gte(schema.withdrawals.createdAt, since),
        ),
      );
    return Number(row?.total ?? 0);
  }

  private async hasOpenDispute(userId: string): Promise<boolean> {
    const { rows } = await db.execute<{ one: number }>(sql`
      SELECT 1 AS one FROM disputes d
      JOIN match_sides s ON s.match_id = d.match_id
      WHERE s.user_id = ${userId}
        AND d.status IN (${sql.join(
          ACTIVE_DISPUTE_STATUSES.map((s) => sql`${s}`),
          sql`, `,
        )})
      LIMIT 1`);
    return rows.length > 0;
  }

  private async byKey(userId: string, key: string): Promise<WithdrawalDto | null> {
    const [w] = await db
      .select({ id: schema.withdrawals.id })
      .from(schema.withdrawals)
      .where(
        and(eq(schema.withdrawals.userId, userId), eq(schema.withdrawals.idempotencyKey, key)),
      );
    return w ? this.dtoById(w.id) : null;
  }

  private async dtoById(id: string): Promise<WithdrawalDto | null> {
    const [r] = await db
      .select({ w: schema.withdrawals, d: schema.payoutDestinations })
      .from(schema.withdrawals)
      .innerJoin(
        schema.payoutDestinations,
        eq(schema.payoutDestinations.id, schema.withdrawals.destinationId),
      )
      .where(eq(schema.withdrawals.id, id));
    return r ? toWithdrawalDto(r.w, r.d) : null;
  }
}

// ---------------------------------------------------------------- helpers

function assertAdmin(me: AuthedUser) {
  if (me.role !== 'admin') throw new ForbiddenException('Admins only');
}

/** HMAC of the account, so duplicates are found without decrypting every saved number. */
function fingerprintOf(bankCode: string, accountNumber: string): string {
  if (!/^\d{10}$/.test(accountNumber)) {
    throw new BadRequestException('Enter the 10-digit account number.');
  }
  return createHmac('sha256', secretBoxKey(env))
    .update(`payout-destination:${bankCode}:${accountNumber}`)
    .digest('hex');
}

async function audit(
  tx: Tx | typeof db,
  actorId: string | null,
  action: string,
  objectType: string,
  objectId: string,
  before: unknown,
  after: unknown,
) {
  await tx.insert(schema.auditLog).values({
    id: uuidv7(),
    actorId,
    action,
    objectType,
    objectId,
    before: before ?? null,
    after: after ?? null,
  });
}

async function emit(tx: Tx, withdrawalId: string, userId: string, status: WithdrawalStatus) {
  await tx.insert(schema.outboxEvents).values({
    id: uuidv7(),
    type: 'withdrawal.updated',
    subjectId: withdrawalId,
    payload: { withdrawalId, userId, status },
  });
}

function pickAuditFields(extra: Record<string, unknown>) {
  const keep = ['failureReason', 'decisionNote', 'providerReference', 'attempts'];
  return Object.fromEntries(Object.entries(extra).filter(([k]) => keep.includes(k)));
}

function reasonsOf(w: WithdrawalRow): string[] {
  return Array.isArray(w.reviewReasons) ? (w.reviewReasons as string[]) : [];
}

function toDestinationDto(d: DestinationRow): DestinationDto {
  return {
    id: d.id,
    bankCode: d.bankCode,
    bankName: d.bankName,
    accountLast4: d.accountLast4,
    accountName: d.accountName,
    nameMatch: d.nameMatch,
    usableAfter: d.usableAfter.toISOString(),
    createdAt: d.createdAt.toISOString(),
  };
}

function toWithdrawalDto(w: WithdrawalRow, d: DestinationRow): WithdrawalDto {
  return {
    id: w.id,
    status: w.status as WithdrawalStatus,
    currency: w.currency,
    amountMinor: w.amountMinor,
    destination: { id: d.id, bankName: d.bankName, accountLast4: d.accountLast4 },
    failureReason: w.failureReason,
    createdAt: w.createdAt.toISOString(),
    paidAt: w.paidAt?.toISOString() ?? null,
  };
}

function isUniqueViolation(error: unknown): boolean {
  const e = error as { code?: string; cause?: { code?: string } };
  return e?.code === '23505' || e?.cause?.code === '23505';
}
