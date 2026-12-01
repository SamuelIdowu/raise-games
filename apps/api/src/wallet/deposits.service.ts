import { ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { env } from '../config/env.instance';
import { db, schema } from '../db/client';
import { open, secretBoxKey } from '../shared/secret-box';
import { ProviderRegistry } from './provider.registry';
import { KYC_TIERS_FOR_WITHDRAWAL } from './withdrawals.rules';

export interface DepositChannelDto {
  provider: string;
  currency: string;
  bankName: string;
  accountNumber: string;
  accountName: string;
}

/**
 * Sprint 19: where a player pays in. One reserved account per player, provider and
 * currency; the provider's deposit callback names it, and `WalletService` credits the
 * player. Real reserved accounts need a verified identity (BVN/NIN), so KYC comes first.
 */
@Injectable()
export class DepositsService {
  constructor(private readonly providers: ProviderRegistry) {}

  async channel(userId: string, currency: string): Promise<DepositChannelDto> {
    const [u] = await db
      .select({
        state: schema.users.jurisdictionState,
        tier: schema.users.identityTier,
        verifiedName: schema.users.verifiedName,
        displayName: schema.users.displayName,
        email: schema.users.email,
        emailVerifiedAt: schema.users.emailVerifiedAt,
      })
      .from(schema.users)
      .where(eq(schema.users.id, userId));
    if (!u) throw new NotFoundException();
    if (!KYC_TIERS_FOR_WITHDRAWAL.includes(u.tier)) {
      throw new ForbiddenException({
        code: 'kyc_required',
        message: 'Verify your identity to get your deposit account.',
      });
    }
    // Sprint 20: no new money in while the player has excluded themselves.
    const [limits] = await db
      .select({ until: schema.limitSettings.selfExcludedUntil })
      .from(schema.limitSettings)
      .where(eq(schema.limitSettings.userId, userId));
    if (limits?.until && limits.until > new Date()) {
      throw new ForbiddenException({
        code: 'self_excluded',
        message: 'You have taken a break from RAISE, so deposits are paused until it ends.',
      });
    }
    const provider = await this.providers.resolve(u.state);
    const existing = await this.find(userId, provider.name, currency);
    if (existing) return existing;

    // Sprint 23: the verified BVN/NIN (CBN rule for reserved accounts), decrypted only here.
    const [identity] = await db
      .select({ idType: schema.kycIdentities.idType, enc: schema.kycIdentities.idNumberEnc })
      .from(schema.kycIdentities)
      .where(eq(schema.kycIdentities.userId, userId));
    const idNumber = identity ? open(secretBoxKey(env), identity.enc) : null;
    const reference = `raise-${userId}-${currency}`;
    const created = await provider.createDepositChannel({
      reference,
      userId,
      currency,
      accountName: u.verifiedName ?? u.displayName ?? 'RAISE player',
      ...(u.email && u.emailVerifiedAt ? { customerEmail: u.email } : {}),
      ...(identity && idNumber ? { [identity.idType]: idNumber } : {}),
    });
    await db
      .insert(schema.depositChannels)
      .values({
        id: uuidv7(),
        userId,
        provider: provider.name,
        currency,
        reference,
        ...created,
      })
      .onConflictDoNothing();
    return (await this.find(userId, provider.name, currency))!;
  }

  private async find(
    userId: string,
    provider: string,
    currency: string,
  ): Promise<DepositChannelDto | null> {
    const [c] = await db
      .select()
      .from(schema.depositChannels)
      .where(
        and(
          eq(schema.depositChannels.userId, userId),
          eq(schema.depositChannels.provider, provider),
          eq(schema.depositChannels.currency, currency),
        ),
      );
    return c
      ? {
          provider: c.provider,
          currency: c.currency,
          bankName: c.bankName,
          accountNumber: c.accountNumber,
          accountName: c.accountName,
        }
      : null;
  }
}
