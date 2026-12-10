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
  /** Every bank the player can pay into, the primary first. Any bank app can send to each. */
  accounts: Array<{ bankName: string; accountNumber: string }>;
  /** No real money can arrive (mock or sandbox): the screen must say so. */
  testMode: boolean;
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
    const existing = await this.find(userId, provider.name, currency, provider.testMode);
    if (existing && existing.alternatesKnown) return existing.dto;

    // Sprint 23: the verified BVN/NIN (CBN rule for reserved accounts), decrypted only here.
    const [identity] = await db
      .select({ idType: schema.kycIdentities.idType, enc: schema.kycIdentities.idNumberEnc })
      .from(schema.kycIdentities)
      .where(eq(schema.kycIdentities.userId, userId));
    // A live provider cannot reserve an account without one, so ask for it before trying.
    if (!existing && !identity && !provider.testMode) {
      throw new ForbiddenException({
        code: 'kyc_id_required',
        message: 'Add your BVN or NIN in identity verification to get your deposit account.',
      });
    }
    const idNumber = identity ? open(secretBoxKey(env), identity.enc) : null;
    const reference = `raise-${userId}-${currency}`;
    const request = {
      reference,
      userId,
      currency,
      accountName: existing?.dto.accountName ?? u.verifiedName ?? u.displayName ?? 'RAISE player',
      ...(u.email && u.emailVerifiedAt ? { customerEmail: u.email } : {}),
      ...(identity && idNumber ? { [identity.idType]: idNumber } : {}),
    };
    if (existing) {
      // Made before alternates were stored: ask once (a lookup by reference, same identity).
      const again = await provider.createDepositChannel(request).catch(() => null);
      // Only trust the answer if it is the same reservation; otherwise keep the one account.
      const alternates =
        again && again.accountNumber === existing.dto.accountNumber ? (again.alternates ?? []) : [];
      await db
        .update(schema.depositChannels)
        .set({ alternateAccounts: alternates })
        .where(
          and(
            eq(schema.depositChannels.userId, userId),
            eq(schema.depositChannels.provider, provider.name),
            eq(schema.depositChannels.currency, currency),
          ),
        );
      return (await this.find(userId, provider.name, currency, provider.testMode))!.dto;
    }
    const created = await provider.createDepositChannel(request);
    await db
      .insert(schema.depositChannels)
      .values({
        id: uuidv7(),
        userId,
        provider: provider.name,
        currency,
        reference,
        bankName: created.bankName,
        accountNumber: created.accountNumber,
        accountName: created.accountName,
        alternateAccounts: created.alternates ?? [],
      })
      .onConflictDoNothing();
    return (await this.find(userId, provider.name, currency, provider.testMode))!.dto;
  }

  private async find(
    userId: string,
    provider: string,
    currency: string,
    testMode: boolean,
  ): Promise<{ dto: DepositChannelDto; alternatesKnown: boolean } | null> {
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
    if (!c) return null;
    const primary = { bankName: c.bankName, accountNumber: c.accountNumber };
    return {
      alternatesKnown: c.alternateAccounts !== null,
      dto: {
        provider: c.provider,
        currency: c.currency,
        bankName: c.bankName,
        accountNumber: c.accountNumber,
        accountName: c.accountName,
        accounts: [primary, ...(c.alternateAccounts ?? [])],
        testMode,
      },
    };
  }
}
