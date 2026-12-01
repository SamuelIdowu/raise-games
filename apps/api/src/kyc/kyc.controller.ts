import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  NotFoundException,
  Param,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { CurrentUser } from '../auth/current-user.decorator';
import { JwtAuthGuard, type AuthedUser } from '../auth/jwt-auth.guard';
import { db, schema } from '../db/client';
import { enforceRateLimit } from '../shared/rate-limit';
import { ZodValidationPipe } from '../shared/zod-validation.pipe';
import { FlagsService } from '../wallet/flags.service';
import { KycService } from './kyc.service';

const startBody = z.object({ level: z.enum(['tier2', 'tier3']).default('tier2') });
const personName = z
  .string()
  .trim()
  .min(2)
  .max(60)
  .regex(/^[\p{L}\u2019' -]+$/u, 'Letters only');
const verifyBody = z.object({
  level: z.enum(['tier2', 'tier3']).default('tier2'),
  idType: z.enum(['bvn', 'nin']),
  idNumber: z.string().regex(/^\d{11}$/, 'Enter the 11-digit number'),
  firstName: personName,
  lastName: personName,
  dateOfBirth: z.iso.date(),
});

/**
 * Sprint 20: the player's identity check. 404 until `wallet_ui` is on for the player's
 * state (KYC only matters once money can move).
 */
@Controller('me/kyc')
@UseGuards(JwtAuthGuard)
export class KycController {
  constructor(
    private readonly kyc: KycService,
    private readonly flags: FlagsService,
  ) {}

  @Get()
  async status(@CurrentUser() user: AuthedUser) {
    await this.gate(user.sub);
    return this.kyc.status(user.sub);
  }

  @Post()
  @HttpCode(200)
  async start(
    @CurrentUser() user: AuthedUser,
    @Body(new ZodValidationPipe(startBody)) body: z.infer<typeof startBody>,
  ) {
    await this.gate(user.sub);
    await enforceRateLimit(`rl:kyc:start:${user.sub}`, 5, 3_600_000);
    return this.kyc.start(user.sub, body.level);
  }

  /** Sprint 23: an immediate BVN/NIN check. Each one costs money, so it is rate limited hard. */
  @Post('verify')
  @HttpCode(200)
  async verify(
    @CurrentUser() user: AuthedUser,
    @Body(new ZodValidationPipe(verifyBody)) body: z.infer<typeof verifyBody>,
  ) {
    await this.gate(user.sub);
    await enforceRateLimit(`rl:kyc:verify:${user.sub}`, 3, 24 * 3_600_000);
    return this.kyc.verify(user.sub, body);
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

/** KYC provider callbacks. Unauthenticated by design: the signature is the authentication. */
@Controller('webhooks/kyc')
export class KycWebhooksController {
  constructor(private readonly kyc: KycService) {}

  @Post(':provider')
  @HttpCode(200)
  async receive(
    @Param('provider') provider: string,
    @Req() req: FastifyRequest & { rawBody?: Buffer },
  ) {
    if (!/^[a-z0-9_-]{1,40}$/.test(provider)) throw new NotFoundException();
    await enforceRateLimit(`rl:webhooks:kyc:${provider}:${req.ip ?? 'unknown'}`, 600, 60_000);
    if (!req.rawBody) throw new BadRequestException('Raw body required');
    return this.kyc.receiveCallback(provider, req.rawBody.toString('utf8'), req.headers);
  }
}
