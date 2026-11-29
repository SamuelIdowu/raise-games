import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  NotFoundException,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { CurrentUser } from '../auth/current-user.decorator';
import { JwtAuthGuard, type AuthedUser } from '../auth/jwt-auth.guard';
import { db, schema } from '../db/client';
import { enforceRateLimit } from '../shared/rate-limit';
import { ZodValidationPipe } from '../shared/zod-validation.pipe';
import { DepositsService } from './deposits.service';
import { FlagsService } from './flags.service';
import { WalletAccountService } from './wallet-account.service';
import { ProviderRegistry } from './provider.registry';
import { WalletService } from './wallet.service';
import { WithdrawalsService } from './withdrawals.service';

const currency = z
  .string()
  .regex(/^[A-Z]{3}$/)
  .default('NGN');

const summaryQuery = z.object({ currency });
const historyQuery = z.object({
  currency,
  cursor: z.string().max(500).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});
const pageQuery = z.object({
  cursor: z.string().max(500).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});
const idParam = z.object({ id: z.uuid() });
const destinationBody = z.object({
  bankCode: z.string().regex(/^[0-9A-Za-z]{3,10}$/, 'Choose a bank'),
  accountNumber: z.string().regex(/^\d{10}$/, 'Enter the 10-digit account number'),
});
const withdrawalBody = z.object({
  destinationId: z.uuid(),
  amountMinor: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  currency,
  idempotencyKey: z.uuid(),
});

/**
 * Sprint 18: the player's own wallet (UX Flow 9). 404 until `wallet_ui` is on for the
 * player's state, like the other Stage 2 endpoints, so Stage 1 shows nothing.
 */
@Controller('me/wallet')
@UseGuards(JwtAuthGuard)
export class WalletAccountController {
  constructor(
    private readonly flags: FlagsService,
    private readonly wallet: WalletAccountService,
    private readonly deposits: DepositsService,
    private readonly withdrawals: WithdrawalsService,
    private readonly stakes: WalletService,
    private readonly registry: ProviderRegistry,
  ) {}

  @Get()
  async summary(
    @CurrentUser() user: AuthedUser,
    @Query(new ZodValidationPipe(summaryQuery)) q: z.infer<typeof summaryQuery>,
  ) {
    await this.gate(user.sub);
    return this.wallet.summary(user.sub, q.currency);
  }

  @Get('history')
  async history(
    @CurrentUser() user: AuthedUser,
    @Query(new ZodValidationPipe(historyQuery)) q: z.infer<typeof historyQuery>,
  ) {
    await this.gate(user.sub);
    return this.wallet.history(user.sub, q.currency, { cursor: q.cursor, limit: q.limit });
  }

  /** Sprint 21: whether this player can stake now, and on what terms. */
  @Get('staking')
  async staking(
    @CurrentUser() user: AuthedUser,
    @Query(new ZodValidationPipe(summaryQuery)) q: z.infer<typeof summaryQuery>,
  ) {
    await this.gate(user.sub);
    return this.stakes.stakingInfo(user.sub, q.currency);
  }

  /** Sprint 22: banks for the add-account form, from the player's provider. */
  @Get('banks')
  async banks(@CurrentUser() user: AuthedUser) {
    await this.gate(user.sub);
    const [u] = await db
      .select({ state: schema.users.jurisdictionState })
      .from(schema.users)
      .where(eq(schema.users.id, user.sub));
    return (await this.registry.resolve(u?.state ?? null)).listBanks();
  }

  // ---------------------------------------------------------------- Sprint 19

  /** The player's reserved deposit account (created on first request; KYC required). */
  @Post('deposit-account')
  @HttpCode(200)
  async depositAccount(
    @CurrentUser() user: AuthedUser,
    @Query(new ZodValidationPipe(summaryQuery)) q: z.infer<typeof summaryQuery>,
  ) {
    await this.gate(user.sub);
    await enforceRateLimit(`rl:wallet:deposit-account:${user.sub}`, 10, 3_600_000);
    return this.deposits.channel(user.sub, q.currency);
  }

  @Get('bank-accounts')
  async bankAccounts(@CurrentUser() user: AuthedUser) {
    await this.gate(user.sub);
    return this.withdrawals.listDestinations(user.sub);
  }

  /** Name enquiry with the provider, then saved; usable after a cooling-off period. */
  @Post('bank-accounts')
  async addBankAccount(
    @CurrentUser() user: AuthedUser,
    @Body(new ZodValidationPipe(destinationBody)) body: z.infer<typeof destinationBody>,
  ) {
    await this.gate(user.sub);
    await enforceRateLimit(`rl:wallet:bank-accounts:${user.sub}`, 10, 3_600_000);
    return this.withdrawals.addDestination(user.sub, body);
  }

  @Delete('bank-accounts/:id')
  @HttpCode(204)
  async removeBankAccount(
    @CurrentUser() user: AuthedUser,
    @Param(new ZodValidationPipe(idParam)) p: z.infer<typeof idParam>,
  ) {
    await this.gate(user.sub);
    await this.withdrawals.removeDestination(user.sub, p.id);
  }

  @Get('withdrawals')
  async myWithdrawals(
    @CurrentUser() user: AuthedUser,
    @Query(new ZodValidationPipe(pageQuery)) q: z.infer<typeof pageQuery>,
  ) {
    await this.gate(user.sub);
    return this.withdrawals.listMine(user.sub, q);
  }

  @Post('withdrawals')
  async withdraw(
    @CurrentUser() user: AuthedUser,
    @Body(new ZodValidationPipe(withdrawalBody)) body: z.infer<typeof withdrawalBody>,
  ) {
    await this.gate(user.sub);
    await enforceRateLimit(`rl:wallet:withdrawals:${user.sub}`, 20, 3_600_000);
    return this.withdrawals.request(user.sub, body);
  }

  private async gate(userId: string) {
    const [u] = await db
      .select({ state: schema.users.jurisdictionState })
      .from(schema.users)
      .where(eq(schema.users.id, userId));
    if (!(await this.flags.isEnabled('wallet_ui', { jurisdiction: u?.state }))) {
      throw new NotFoundException();
    }
  }
}
