import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  NotFoundException,
  Param,
  Post,
  Put,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { eq } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { z } from 'zod';
import { CurrentUser } from '../auth/current-user.decorator';
import { JwtAuthGuard, type AuthedUser } from '../auth/jwt-auth.guard';
import { db, schema } from '../db/client';
import { ZodValidationPipe } from '../shared/zod-validation.pipe';
import { enforceRateLimit } from '../shared/rate-limit';
import { FlagsService } from './flags.service';
import { type LimitState, applyChange, settlePending } from './limits';
import { WalletService } from './wallet.service';

const limit = z.number().int().min(0).max(1_000_000_000_00).nullable();
const periods = z.object({
  daily: limit.optional(),
  weekly: limit.optional(),
  monthly: limit.optional(),
});
const limitsBody = z
  .object({
    /** Stake limits (kept as `limits` for Sprint 13 clients). */
    limits: periods.optional(),
    /** Sprint 20: deposit limits, same cooling-off rules. */
    depositLimits: periods.optional(),
    selfExcludeDays: z.number().int().min(1).max(3650).optional(),
  })
  .refine(
    (b) =>
      b.limits !== undefined || b.depositLimits !== undefined || b.selfExcludeDays !== undefined,
    'Nothing to change',
  );
const currencyQuery = z.object({
  currency: z
    .string()
    .regex(/^[A-Z]{3}$/)
    .default('NGN'),
});

/**
 * Provider webhooks (F13.2). Unauthenticated by design: the signature is the
 * authentication. 404 for any provider without a configured secret.
 */
@Controller('webhooks')
export class WebhooksController {
  constructor(private readonly wallet: WalletService) {}

  @Post('providers/:provider')
  @HttpCode(200)
  async receive(
    @Param('provider') provider: string,
    @Req() req: FastifyRequest & { rawBody?: Buffer },
  ) {
    if (!/^[a-z0-9_-]{1,40}$/.test(provider)) throw new NotFoundException();
    await enforceRateLimit(`rl:webhooks:${provider}:${req.ip ?? 'unknown'}`, 600, 60_000);
    if (!req.rawBody) throw new BadRequestException('Raw body required');
    // Each adapter checks its own signature header(s) over the raw body.
    return this.wallet.receiveWebhook(provider, req.rawBody.toString('utf8'), req.headers);
  }
}

/**
 * Responsible-gaming limits and self-exclusion (F13.5; Sprint 20 adds deposit limits and
 * what has been used against each limit). The endpoints answer 404 until
 * `responsible_gaming_settings` is on for the player's state.
 *
 * Tightening applies at once; loosening waits 24 hours; a break (self-exclusion) can be
 * extended but never shortened. Stake limits are enforced in the stake check; deposits past
 * a deposit limit are credited (the money has moved) and flagged for moderators.
 */
@Controller('me/limits')
@UseGuards(JwtAuthGuard)
export class LimitsController {
  constructor(
    private readonly flags: FlagsService,
    private readonly wallet: WalletService,
  ) {}

  @Get()
  async get(
    @CurrentUser() user: AuthedUser,
    @Query(new ZodValidationPipe(currencyQuery)) q: z.infer<typeof currencyQuery>,
  ) {
    await this.gate(user.sub);
    const now = new Date();
    const { stake, deposit } = await this.load(user.sub, now);
    return this.view(user.sub, q.currency, stake, deposit, now);
  }

  @Put()
  async update(
    @CurrentUser() user: AuthedUser,
    @Body(new ZodValidationPipe(limitsBody)) body: z.infer<typeof limitsBody>,
  ) {
    await this.gate(user.sub);
    await enforceRateLimit(`rl:limits:${user.sub}`, 20, 3_600_000);
    const now = new Date();
    const current = await this.load(user.sub, now);
    const stake = applyChange(
      current.stake,
      { limits: body.limits, selfExcludeDays: body.selfExcludeDays },
      now,
    );
    const deposit = applyChange(current.deposit, { limits: body.depositLimits }, now);
    const row = {
      dailyStakeLimitMinor: stake.limits.daily,
      weeklyStakeLimitMinor: stake.limits.weekly,
      monthlyStakeLimitMinor: stake.limits.monthly,
      pendingLimits: stake.pending,
      pendingEffectiveAt: stake.pendingEffectiveAt,
      selfExcludedUntil: stake.selfExcludedUntil,
      dailyDepositLimitMinor: deposit.limits.daily,
      weeklyDepositLimitMinor: deposit.limits.weekly,
      monthlyDepositLimitMinor: deposit.limits.monthly,
      pendingDepositLimits: deposit.pending,
      pendingDepositEffectiveAt: deposit.pendingEffectiveAt,
      updatedAt: now,
    };
    await db.transaction(async (tx) => {
      await tx
        .insert(schema.limitSettings)
        .values({ userId: user.sub, ...row })
        .onConflictDoUpdate({ target: schema.limitSettings.userId, set: row });
      await tx.insert(schema.auditLog).values({
        id: uuidv7(),
        actorId: user.sub,
        action: 'rg.limits_changed',
        objectType: 'user',
        objectId: user.sub,
        before: null,
        after: body,
      });
    });
    return this.view(user.sub, 'NGN', stake, deposit, now);
  }

  private async view(
    userId: string,
    currency: string,
    stake: LimitState,
    deposit: LimitState,
    now: Date,
  ) {
    const [stakeUsed, depositUsed] = await Promise.all([
      this.wallet.stakeSpend(userId, currency, now),
      this.wallet.depositSpend(userId, currency, now),
    ]);
    const used = (rows: Array<{ period: string; usedMinor: number }>) =>
      Object.fromEntries(rows.map((r) => [r.period, r.usedMinor]));
    return {
      ...toView(stake),
      currency,
      stakeUsed: used(stakeUsed),
      deposit: {
        limits: deposit.limits,
        pending: deposit.pending,
        pendingEffectiveAt: deposit.pendingEffectiveAt?.toISOString() ?? null,
        used: used(depositUsed),
      },
    };
  }

  private async gate(userId: string) {
    const [u] = await db
      .select({ state: schema.users.jurisdictionState })
      .from(schema.users)
      .where(eq(schema.users.id, userId));
    if (!(await this.flags.isEnabled('responsible_gaming_settings', { jurisdiction: u?.state }))) {
      throw new NotFoundException();
    }
  }

  private async load(
    userId: string,
    now: Date,
  ): Promise<{ stake: LimitState; deposit: LimitState }> {
    const [r] = await db
      .select()
      .from(schema.limitSettings)
      .where(eq(schema.limitSettings.userId, userId));
    const selfExcludedUntil = r?.selfExcludedUntil ?? null;
    return {
      stake: settlePending(
        {
          limits: {
            daily: r?.dailyStakeLimitMinor ?? null,
            weekly: r?.weeklyStakeLimitMinor ?? null,
            monthly: r?.monthlyStakeLimitMinor ?? null,
          },
          pending: (r?.pendingLimits as LimitState['pending']) ?? null,
          pendingEffectiveAt: r?.pendingEffectiveAt ?? null,
          selfExcludedUntil,
        },
        now,
      ),
      deposit: settlePending(
        {
          limits: {
            daily: r?.dailyDepositLimitMinor ?? null,
            weekly: r?.weeklyDepositLimitMinor ?? null,
            monthly: r?.monthlyDepositLimitMinor ?? null,
          },
          pending: (r?.pendingDepositLimits as LimitState['pending']) ?? null,
          pendingEffectiveAt: r?.pendingDepositEffectiveAt ?? null,
          selfExcludedUntil: null,
        },
        now,
      ),
    };
  }
}

function toView(s: LimitState) {
  return {
    limits: s.limits,
    pending: s.pending,
    pendingEffectiveAt: s.pendingEffectiveAt?.toISOString() ?? null,
    selfExcludedUntil: s.selfExcludedUntil?.toISOString() ?? null,
  };
}
