import { Controller, Get, NotFoundException, Query, UseGuards } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { CurrentUser } from '../auth/current-user.decorator';
import { JwtAuthGuard, type AuthedUser } from '../auth/jwt-auth.guard';
import { db, schema } from '../db/client';
import { ZodValidationPipe } from '../shared/zod-validation.pipe';
import { FlagsService } from './flags.service';
import { WalletAccountService } from './wallet-account.service';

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
