import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { and, desc, eq, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import type { AuthedUser } from '../auth/jwt-auth.guard';
import { db, schema } from '../db/client';
import type { Tx } from '../db/tx';
import { treasuryTransferLegs } from '../ledger/ledger.math';
import { LedgerService } from '../ledger/ledger.service';
import { ProviderRegistry } from './provider.registry';

export interface StakeBand {
  label: string;
  minMinor: number;
  maxMinor: number;
}

export interface FeeScheduleInput {
  currency: string;
  feeBps: number;
  payoutHoldHours: number;
  stakeBands: StakeBand[];
}

export interface WithdrawalLimitInput {
  scope: 'tier' | 'default';
  key: string;
  currency: string;
  minMinor: number;
  maxPerRequestMinor: number;
  dailyMaxMinor: number;
  monthlyMaxMinor: number;
  reviewThresholdMinor: number;
  secondApproverThresholdMinor: number;
  destinationCooldownHours: number;
}

/**
 * Sprint 19: the money settings the owner decides (PRD "Revenue model"), edited from the
 * admin console. All of it is data with versions: a challenge keeps the fee schedule
 * version it was created under; a new stake cap or withdrawal limit replaces the active
 * one in the same transaction. Admins only; every change writes an audit line.
 */
@Injectable()
export class MoneyAdminService {
  constructor(
    private readonly ledger: LedgerService,
    private readonly providers: ProviderRegistry,
  ) {}

  // ---------------------------------------------------------------- wallet transfers

  /**
   * Record money the platform itself moved between its bank and a provider wallet: 'in'
   * when it funded the wallet, 'out' when it took money out (e.g. fees earned). Without
   * this the wallet balance and the books drift apart and reconciliation reports it.
   * Idempotent on the bank reference: the same transfer recorded twice books once.
   */
  async recordWalletTransfer(
    me: AuthedUser,
    input: {
      provider: string;
      currency: string;
      direction: 'in' | 'out';
      amountMinor: number;
      bankReference: string;
      note: string;
    },
  ) {
    assertAdmin(me);
    try {
      this.providers.byName(input.provider);
    } catch {
      throw new NotFoundException('No such payment provider');
    }
    return db.transaction(async (tx) => {
      const posted = await this.ledger.post(
        {
          idempotencyKey: `treasury:${input.provider}:${input.bankReference}`,
          kind: 'treasury_transfer',
          currency: input.currency,
          legs: treasuryTransferLegs(input.provider, input.amountMinor, input.direction),
          reference: { type: 'treasury_transfer', id: input.bankReference },
        },
        tx,
      );
      if (!posted.replayed) {
        await audit(tx, me.sub, 'wallet.treasury_transfer', 'ledger_transaction', posted.id, null, {
          provider: input.provider,
          currency: input.currency,
          direction: input.direction,
          amountMinor: input.amountMinor,
          bankReference: input.bankReference,
          note: input.note,
        });
      }
      return { transactionId: posted.id, replayed: posted.replayed };
    });
  }

  // ---------------------------------------------------------------- fee schedules

  async listFeeSchedules(me: AuthedUser, currency?: string) {
    assertAdmin(me);
    return db
      .select()
      .from(schema.feeRules)
      .where(currency ? eq(schema.feeRules.currency, currency) : undefined)
      .orderBy(schema.feeRules.currency, desc(schema.feeRules.version));
  }

  /** A new schedule is a new version, inactive until activated. */
  async createFeeSchedule(me: AuthedUser, input: FeeScheduleInput) {
    assertAdmin(me);
    assertBands(input.stakeBands);
    return db.transaction(async (tx) => {
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtext(${`fee_rules:${input.currency}`}))`,
      );
      const [max] = await tx
        .select({ v: sql<number>`coalesce(max(${schema.feeRules.version}), 0)::int` })
        .from(schema.feeRules)
        .where(eq(schema.feeRules.currency, input.currency));
      const row = {
        id: uuidv7(),
        version: (max?.v ?? 0) + 1,
        currency: input.currency,
        params: {
          feeBps: input.feeBps,
          payoutHoldHours: input.payoutHoldHours,
          stakeBands: input.stakeBands,
        },
        active: false,
      };
      await tx.insert(schema.feeRules).values(row);
      await audit(tx, me.sub, 'fee_schedule.created', 'fee_rule', row.id, null, row);
      return row;
    });
  }

  /**
   * Make one version the schedule new challenges use. Placeholder versions (no fee set)
   * cannot be activated, so an owner decision is never filled in by accident.
   */
  async activateFeeSchedule(me: AuthedUser, id: string) {
    assertAdmin(me);
    return db.transaction(async (tx) => {
      const [rule] = await tx
        .select()
        .from(schema.feeRules)
        .where(eq(schema.feeRules.id, id))
        .for('update');
      if (!rule) throw new NotFoundException();
      const params = rule.params as { feeBps?: unknown };
      if (typeof params.feeBps !== 'number') {
        throw new ConflictException('This schedule has no fee set, so it cannot be activated.');
      }
      const [before] = await tx
        .select({ id: schema.feeRules.id, version: schema.feeRules.version })
        .from(schema.feeRules)
        .where(and(eq(schema.feeRules.currency, rule.currency), eq(schema.feeRules.active, true)));
      await tx
        .update(schema.feeRules)
        .set({ active: false })
        .where(and(eq(schema.feeRules.currency, rule.currency), eq(schema.feeRules.active, true)));
      await tx.update(schema.feeRules).set({ active: true }).where(eq(schema.feeRules.id, id));
      await audit(tx, me.sub, 'fee_schedule.activated', 'fee_rule', id, before ?? null, {
        version: rule.version,
        currency: rule.currency,
        params: rule.params,
      });
      return { ...rule, active: true };
    });
  }

  // ---------------------------------------------------------------- stake caps

  async listStakeLimits(me: AuthedUser) {
    assertAdmin(me);
    return db
      .select()
      .from(schema.stakeLimitRules)
      .where(eq(schema.stakeLimitRules.active, true))
      .orderBy(
        schema.stakeLimitRules.currency,
        schema.stakeLimitRules.scope,
        schema.stakeLimitRules.key,
      );
  }

  /** New version of one cap (scope, key, currency); the previous one is retired with it. */
  async setStakeLimit(
    me: AuthedUser,
    input: { scope: 'tier' | 'restriction'; key: string; currency: string; maxStakeMinor: number },
  ) {
    assertAdmin(me);
    const t = schema.stakeLimitRules;
    return db.transaction(async (tx) => {
      const same = and(
        eq(t.scope, input.scope),
        eq(t.key, input.key),
        eq(t.currency, input.currency),
      );
      const [prev] = await tx
        .select()
        .from(t)
        .where(same)
        .orderBy(desc(t.version))
        .limit(1)
        .for('update');
      await tx
        .update(t)
        .set({ active: false })
        .where(and(same, eq(t.active, true)));
      const row = { id: uuidv7(), ...input, version: (prev?.version ?? 0) + 1, active: true };
      await tx.insert(t).values(row);
      await audit(tx, me.sub, 'stake_limit.set', 'stake_limit_rule', row.id, prev ?? null, row);
      return row;
    });
  }

  // ---------------------------------------------------------------- withdrawal limits

  async listWithdrawalLimits(me: AuthedUser) {
    assertAdmin(me);
    return db
      .select()
      .from(schema.withdrawalLimitRules)
      .where(eq(schema.withdrawalLimitRules.active, true))
      .orderBy(schema.withdrawalLimitRules.currency, schema.withdrawalLimitRules.key);
  }

  async setWithdrawalLimit(me: AuthedUser, input: WithdrawalLimitInput) {
    assertAdmin(me);
    const t = schema.withdrawalLimitRules;
    return db.transaction(async (tx) => {
      const same = and(
        eq(t.scope, input.scope),
        eq(t.key, input.key),
        eq(t.currency, input.currency),
      );
      const [prev] = await tx
        .select()
        .from(t)
        .where(same)
        .orderBy(desc(t.version))
        .limit(1)
        .for('update');
      await tx
        .update(t)
        .set({ active: false })
        .where(and(same, eq(t.active, true)));
      const row = {
        id: uuidv7(),
        ...input,
        version: (prev?.version ?? 0) + 1,
        active: true,
        createdById: me.sub,
      };
      await tx.insert(t).values(row);
      await audit(
        tx,
        me.sub,
        'withdrawal_limit.set',
        'withdrawal_limit_rule',
        row.id,
        prev ?? null,
        row,
      );
      return row;
    });
  }
}

function assertAdmin(me: AuthedUser) {
  if (me.role !== 'admin') throw new ForbiddenException('Admins only');
}

/** Bands are ranges, in order, without overlaps (ADR 0003: a band shows its range). */
function assertBands(bands: StakeBand[]) {
  const sorted = [...bands].sort((a, b) => a.minMinor - b.minMinor);
  for (let i = 0; i < sorted.length; i++) {
    const b = sorted[i]!;
    if (b.maxMinor < b.minMinor)
      throw new ConflictException(`Band "${b.label}" ends before it starts.`);
    const next = sorted[i + 1];
    if (next && next.minMinor <= b.maxMinor) {
      throw new ConflictException(`Bands "${b.label}" and "${next.label}" overlap.`);
    }
  }
}

async function audit(
  tx: Tx,
  actorId: string,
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
