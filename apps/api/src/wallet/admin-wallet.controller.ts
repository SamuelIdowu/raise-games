import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  Param,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';
import { z } from 'zod';
import { CurrentUser } from '../auth/current-user.decorator';
import { JwtAuthGuard, type AuthedUser } from '../auth/jwt-auth.guard';
import { StaffMfaGuard, StepUp } from '../moderation/mfa';
import { enforceRateLimit } from '../shared/rate-limit';
import { ZodValidationPipe } from '../shared/zod-validation.pipe';
import { MoneyAdminService } from './money-admin.service';
import { ReconciliationService } from './reconciliation.service';
import { WalletAccountService } from './wallet-account.service';
import { WalletService } from './wallet.service';
import { WITHDRAWAL_STATUSES } from './withdrawals.rules';
import { WithdrawalsService } from './withdrawals.service';

const currency = z.string().regex(/^[A-Z]{3}$/);
const minor = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const idParam = z.object({ id: z.uuid() });
type IdParam = z.infer<typeof idParam>;

const queueQ = z.object({
  status: z.enum(WITHDRAWAL_STATUSES).default('review'),
  cursor: z.string().max(500).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});
const noteBody = z.object({ note: z.string().trim().max(500).optional() });
const reasonBody = z.object({ reason: z.string().trim().min(5).max(500) });
const codeBody = z.object({
  code: z
    .string()
    .trim()
    .regex(/^\d{4,8}$/, 'Enter the code from the email'),
});

const feeScheduleBody = z.object({
  currency,
  feeBps: z.number().int().min(0).max(10_000),
  payoutHoldHours: z
    .number()
    .int()
    .min(0)
    .max(24 * 30),
  stakeBands: z
    .array(z.object({ label: z.string().trim().min(1).max(40), minMinor: minor, maxMinor: minor }))
    .max(20)
    .default([]),
});
const stakeLimitBody = z.object({
  scope: z.enum(['tier', 'restriction']),
  key: z.string().trim().min(1).max(64),
  currency,
  maxStakeMinor: minor,
});
const withdrawalLimitBody = z.object({
  scope: z.enum(['tier', 'default']),
  key: z.string().trim().min(1).max(64),
  currency,
  minMinor: minor.min(1),
  maxPerRequestMinor: minor,
  dailyMaxMinor: minor,
  monthlyMaxMinor: minor,
  reviewThresholdMinor: minor.min(1),
  secondApproverThresholdMinor: minor,
  destinationCooldownHours: z
    .number()
    .int()
    .min(0)
    .max(24 * 30),
});
/** Staging test deposits: up to ₦1,000,000 at a time. */
const simulateDepositBody = z.object({
  userId: z.uuid(),
  currency: currency.default('NGN'),
  amountMinor: z.number().int().min(100).max(100_000_000),
  note: z.string().trim().max(500).optional(),
});
const walletTransferBody = z.object({
  provider: z.string().regex(/^[a-z0-9_-]{1,40}$/),
  currency,
  direction: z.enum(['in', 'out']),
  amountMinor: minor.min(1),
  bankReference: z.string().trim().min(4).max(100),
  note: z.string().trim().min(5).max(500),
});
const assignBody = z.object({
  userId: z.uuid(),
  note: z.string().trim().min(5).max(500),
});
const ledgerQ = z.object({
  currency: currency.default('NGN'),
  cursor: z.string().max(500).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

/**
 * Sprint 19: the admin money console (UX "Stage 2 adds: a payout and withdrawal review
 * queue, refunds, fee configuration, and stake-limit settings"). Staff MFA on every route;
 * decisions that move money or change fees need a fresh code (step-up). The services
 * check that the caller is an admin.
 */
@Controller('admin/wallet')
@UseGuards(JwtAuthGuard, StaffMfaGuard)
export class AdminWalletController {
  constructor(
    private readonly withdrawals: WithdrawalsService,
    private readonly money: MoneyAdminService,
    private readonly accounts: WalletAccountService,
    private readonly wallet: WalletService,
    private readonly reconciliation: ReconciliationService,
  ) {}

  // ---------------------------------------------------------------- withdrawals

  @Get('withdrawals')
  queue(
    @CurrentUser() me: AuthedUser,
    @Query(new ZodValidationPipe(queueQ)) q: z.infer<typeof queueQ>,
  ) {
    return this.withdrawals.queue(me, q);
  }

  @Get('withdrawals/:id')
  detail(@CurrentUser() me: AuthedUser, @Param(new ZodValidationPipe(idParam)) p: IdParam) {
    return this.withdrawals.detail(me, p.id);
  }

  @Post('withdrawals/:id/approve')
  @HttpCode(200)
  @StepUp()
  approve(
    @CurrentUser() me: AuthedUser,
    @Param(new ZodValidationPipe(idParam)) p: IdParam,
    @Body(new ZodValidationPipe(noteBody)) b: z.infer<typeof noteBody>,
  ) {
    return this.withdrawals.approve(me, p.id, b.note);
  }

  @Post('withdrawals/:id/reject')
  @HttpCode(200)
  @StepUp()
  reject(
    @CurrentUser() me: AuthedUser,
    @Param(new ZodValidationPipe(idParam)) p: IdParam,
    @Body(new ZodValidationPipe(reasonBody)) b: z.infer<typeof reasonBody>,
  ) {
    return this.withdrawals.reject(me, p.id, b.reason);
  }

  @Post('withdrawals/:id/retry')
  @HttpCode(200)
  retry(@CurrentUser() me: AuthedUser, @Param(new ZodValidationPipe(idParam)) p: IdParam) {
    return this.withdrawals.retry(me, p.id);
  }

  /** Two-factor approval: the one-time code the provider emailed for a held transfer. */
  @Post('withdrawals/:id/authorize')
  @HttpCode(200)
  @StepUp()
  async authorize(
    @CurrentUser() me: AuthedUser,
    @Param(new ZodValidationPipe(idParam)) p: IdParam,
    @Body(new ZodValidationPipe(codeBody)) b: z.infer<typeof codeBody>,
  ) {
    // Guessing a code is cheap; the provider also locks after failures.
    await enforceRateLimit(`rl:admin:withdrawal-authorize:${p.id}`, 5, 15 * 60_000);
    return this.withdrawals.authorize(me, p.id, b.code);
  }

  @Post('withdrawals/:id/resend-code')
  @HttpCode(204)
  async resendCode(
    @CurrentUser() me: AuthedUser,
    @Param(new ZodValidationPipe(idParam)) p: IdParam,
  ) {
    await enforceRateLimit(`rl:admin:withdrawal-resend:${p.id}`, 3, 15 * 60_000);
    await this.withdrawals.resendCode(me, p.id);
  }

  @Post('withdrawals/:id/give-up')
  @HttpCode(200)
  @StepUp()
  giveUp(
    @CurrentUser() me: AuthedUser,
    @Param(new ZodValidationPipe(idParam)) p: IdParam,
    @Body(new ZodValidationPipe(reasonBody)) b: z.infer<typeof reasonBody>,
  ) {
    return this.withdrawals.giveUp(me, p.id, b.reason);
  }

  // ---------------------------------------------------------------- fees and limits

  @Get('fee-schedules')
  feeSchedules(@CurrentUser() me: AuthedUser) {
    return this.money.listFeeSchedules(me);
  }

  @Post('fee-schedules')
  createFeeSchedule(
    @CurrentUser() me: AuthedUser,
    @Body(new ZodValidationPipe(feeScheduleBody)) b: z.infer<typeof feeScheduleBody>,
  ) {
    return this.money.createFeeSchedule(me, b);
  }

  @Post('fee-schedules/:id/activate')
  @HttpCode(200)
  @StepUp()
  activateFeeSchedule(
    @CurrentUser() me: AuthedUser,
    @Param(new ZodValidationPipe(idParam)) p: IdParam,
  ) {
    return this.money.activateFeeSchedule(me, p.id);
  }

  @Get('stake-limits')
  stakeLimits(@CurrentUser() me: AuthedUser) {
    return this.money.listStakeLimits(me);
  }

  @Put('stake-limits')
  @StepUp()
  setStakeLimit(
    @CurrentUser() me: AuthedUser,
    @Body(new ZodValidationPipe(stakeLimitBody)) b: z.infer<typeof stakeLimitBody>,
  ) {
    return this.money.setStakeLimit(me, b);
  }

  @Get('withdrawal-limits')
  withdrawalLimits(@CurrentUser() me: AuthedUser) {
    return this.money.listWithdrawalLimits(me);
  }

  @Put('withdrawal-limits')
  @StepUp()
  setWithdrawalLimit(
    @CurrentUser() me: AuthedUser,
    @Body(new ZodValidationPipe(withdrawalLimitBody)) b: z.infer<typeof withdrawalLimitBody>,
  ) {
    return this.money.setWithdrawalLimit(me, b);
  }

  // ---------------------------------------------------------------- reconciliation (Sprint 23)

  /** The reconciliation report on demand (the same one the nightly job runs). */
  @Get('reconciliation')
  reconciliationReport(@CurrentUser() me: AuthedUser) {
    assertAdmin(me);
    return this.reconciliation.reconcile();
  }

  /**
   * Record money moved between the platform's bank and a provider wallet by hand (a
   * top-up, or a sweep out), so reconciliation's wallet check stays true.
   */
  @Post('wallet-transfers')
  @HttpCode(200)
  @StepUp()
  recordWalletTransfer(
    @CurrentUser() me: AuthedUser,
    @Body(new ZodValidationPipe(walletTransferBody)) b: z.infer<typeof walletTransferBody>,
  ) {
    return this.money.recordWalletTransfer(me, b);
  }

  @Get('unmatched-deposits')
  unmatchedDeposits(@CurrentUser() me: AuthedUser) {
    return this.wallet.unmatchedDeposits(me);
  }

  /** Credit money that arrived for no known account to the player it belongs to. */
  @Post('unmatched-deposits/:id/assign')
  @HttpCode(200)
  @StepUp()
  assignUnmatched(
    @CurrentUser() me: AuthedUser,
    @Param(new ZodValidationPipe(idParam)) p: IdParam,
    @Body(new ZodValidationPipe(assignBody)) b: z.infer<typeof assignBody>,
  ) {
    return this.wallet.assignUnmatchedDeposit(me, p.id, b.userId, b.note);
  }

  /** Staging: credit a tester through the real deposit callback path (test mode only). */
  @Post('simulated-deposits')
  @HttpCode(200)
  @StepUp()
  async simulateDeposit(
    @CurrentUser() me: AuthedUser,
    @Body(new ZodValidationPipe(simulateDepositBody)) b: z.infer<typeof simulateDepositBody>,
  ) {
    await enforceRateLimit(`rl:admin:simulate-deposit:${me.sub}`, 30, 3_600_000);
    return this.wallet.simulateDeposit(me, b);
  }

  // ---------------------------------------------------------------- per-player ledger

  @Get('users/:id')
  async userWallet(
    @CurrentUser() me: AuthedUser,
    @Param(new ZodValidationPipe(idParam)) p: IdParam,
    @Query(new ZodValidationPipe(ledgerQ)) q: z.infer<typeof ledgerQ>,
  ) {
    assertAdmin(me);
    const [summary, history] = await Promise.all([
      this.accounts.summary(p.id, q.currency),
      this.accounts.history(p.id, q.currency, { cursor: q.cursor, limit: q.limit }),
    ]);
    return { summary, history };
  }
}

function assertAdmin(me: AuthedUser) {
  if (me.role !== 'admin') throw new ForbiddenException('Admins only');
}
