import { ForbiddenException, Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { and, desc, eq, gt, isNull } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { db, schema } from '../db/client';
import type { Tx } from '../db/tx';
import { compareNames } from '../wallet/withdrawals.rules';
import type { KycLevel, KycProviderPort, KycResult } from './kyc-provider.port';
import { nextIdentityState } from './kyc.rules';

/** Same token the module binds the active adapter to (kept here to avoid an import cycle). */
export const KYC_PROVIDER = Symbol('KYC_PROVIDER');

/** A started check is reused for this long instead of opening another one. */
const SESSION_REUSE_MS = 24 * 3_600_000;

const LEVEL_RANK: Record<string, number> = {
  tier0_unverified: 0,
  tier1_phone_verified: 1,
  tier2_kyc: 2,
  tier3_kyc_plus: 3,
};

export interface KycStatusDto {
  identityTier: string;
  kycStatus: string;
  ageVerificationStatus: string;
  verifiedName: string | null;
  session: { level: KycLevel; status: string; url: string | null; createdAt: string } | null;
}

/**
 * Identity checks (audit B31, Sprint 20).
 *
 * - `start` opens a check with the provider; one started check per level is reused for a
 *   day, so repeated taps do not open (and pay for) new ones.
 * - `receiveCallback` stores the signed callback (the (provider, event id) key makes a
 *   replay a no-op), finds the session by reference, and applies the result in the same
 *   transaction.
 * - `applyResult` moves tier, KYC and age status, records the verified legal name, and
 *   re-checks saved bank accounts against it; stake caps follow the tier through
 *   `stake_limit_rules`. The change, its audit row and a `kyc.result` outbox event commit
 *   together with the user row locked.
 */
@Injectable()
export class KycService {
  private readonly logger = new Logger(KycService.name);

  constructor(@Inject(KYC_PROVIDER) private readonly provider: KycProviderPort) {}

  async status(userId: string): Promise<KycStatusDto> {
    const [u] = await db
      .select({
        identityTier: schema.users.identityTier,
        kycStatus: schema.users.kycStatus,
        ageVerificationStatus: schema.users.ageVerificationStatus,
        verifiedName: schema.users.verifiedName,
      })
      .from(schema.users)
      .where(eq(schema.users.id, userId));
    if (!u) throw new NotFoundException();
    const [s] = await db
      .select()
      .from(schema.kycSessions)
      .where(eq(schema.kycSessions.userId, userId))
      .orderBy(desc(schema.kycSessions.createdAt))
      .limit(1);
    return {
      ...u,
      session: s
        ? {
            level: s.level as KycLevel,
            status: s.status,
            url: s.url,
            createdAt: s.createdAt.toISOString(),
          }
        : null,
    };
  }

  async start(userId: string, level: KycLevel): Promise<KycStatusDto> {
    const [u] = await db
      .select({
        tier: schema.users.identityTier,
        ageStatus: schema.users.ageVerificationStatus,
      })
      .from(schema.users)
      .where(eq(schema.users.id, userId));
    if (!u) throw new NotFoundException();
    if (u.ageStatus === 'rejected') {
      throw new ForbiddenException({
        code: 'age_rejected',
        message: 'Your age check did not pass, so money features are not available.',
      });
    }
    const wanted = level === 'tier3' ? 3 : 2;
    if ((LEVEL_RANK[u.tier] ?? 0) >= wanted) return this.status(userId);

    const [open] = await db
      .select({ id: schema.kycSessions.id })
      .from(schema.kycSessions)
      .where(
        and(
          eq(schema.kycSessions.userId, userId),
          eq(schema.kycSessions.level, level),
          eq(schema.kycSessions.status, 'started'),
          gt(schema.kycSessions.createdAt, new Date(Date.now() - SESSION_REUSE_MS)),
        ),
      )
      .limit(1);
    if (open) return this.status(userId);

    const id = uuidv7();
    const session = await this.provider.start({ key: id, userId, level });
    await db.transaction(async (tx) => {
      await tx.insert(schema.kycSessions).values({
        id,
        userId,
        provider: this.provider.name,
        level,
        reference: session.reference,
        url: session.url,
      });
      await tx
        .update(schema.users)
        .set({ kycStatus: 'pending' })
        .where(eq(schema.users.id, userId));
      await tx.insert(schema.auditLog).values({
        id: uuidv7(),
        actorId: userId,
        action: 'kyc.started',
        objectType: 'kyc_session',
        objectId: id,
        before: null,
        after: { level, provider: this.provider.name },
      });
    });
    return this.status(userId);
  }

  /** A provider callback. Returns the outcome stored on the webhook row. */
  async receiveCallback(
    providerName: string,
    rawBody: string,
    headers: Record<string, string | string[] | undefined>,
  ): Promise<{ status: string }> {
    if (providerName !== this.provider.name) throw new NotFoundException();
    const cb = this.provider.verifyCallback(rawBody, headers);
    const source = `kyc:${providerName}`;

    return db.transaction(async (tx) => {
      const [stored] = await tx
        .insert(schema.providerWebhookEvents)
        .values({
          id: uuidv7(),
          provider: source,
          eventId: cb.eventId,
          eventType: cb.eventType,
          payload: cb.payload,
        })
        .onConflictDoNothing({
          target: [schema.providerWebhookEvents.provider, schema.providerWebhookEvents.eventId],
        })
        .returning({ id: schema.providerWebhookEvents.id });
      if (!stored) return { status: 'duplicate' };

      const outcome = await this.applyCallback(tx, providerName, cb);
      await tx
        .update(schema.providerWebhookEvents)
        .set({ processedAt: new Date(), outcome })
        .where(eq(schema.providerWebhookEvents.id, stored.id));
      return { status: outcome };
    });
  }

  private async applyCallback(
    tx: Tx,
    providerName: string,
    cb: ReturnType<KycProviderPort['verifyCallback']>,
  ): Promise<string> {
    const [s] = await tx
      .select()
      .from(schema.kycSessions)
      .where(
        and(
          eq(schema.kycSessions.provider, providerName),
          eq(schema.kycSessions.reference, cb.reference),
        ),
      )
      .for('update');
    if (!s) {
      this.logger.error({ event: 'kyc.unknown_session', reference: cb.reference }, 'unknown');
      return 'failed: unknown session';
    }
    if (s.status !== 'started') return 'recorded'; // already decided
    await this.applyResult(
      {
        provider: providerName,
        reference: cb.reference,
        userId: s.userId,
        level: s.level as KycLevel,
        outcome: cb.outcome,
        ageVerified: cb.ageVerified,
        verifiedName: cb.verifiedName,
      },
      tx,
    );
    const passed = cb.outcome === 'verified' && cb.ageVerified !== false;
    await tx
      .update(schema.kycSessions)
      .set({ status: passed ? 'verified' : 'rejected', updatedAt: new Date() })
      .where(eq(schema.kycSessions.id, s.id));
    // Not 'applied': reconciliation reserves that for callbacks with a ledger posting.
    return 'recorded';
  }

  async applyResult(result: KycResult, tx?: Tx): Promise<void> {
    const run = async (t: Tx) => {
      const [user] = await t
        .select({
          tier: schema.users.identityTier,
          kycStatus: schema.users.kycStatus,
          ageStatus: schema.users.ageVerificationStatus,
          verifiedName: schema.users.verifiedName,
        })
        .from(schema.users)
        .where(eq(schema.users.id, result.userId))
        .for('update');
      if (!user) throw new NotFoundException('Player not found');

      const next = nextIdentityState(user, result);
      const verifiedName =
        next.kycStatus === 'verified' && result.verifiedName
          ? result.verifiedName
          : user.verifiedName;
      await t
        .update(schema.users)
        .set({
          identityTier: next.tier,
          kycStatus: next.kycStatus,
          ageVerificationStatus: next.ageStatus,
          verifiedName,
        })
        .where(eq(schema.users.id, result.userId));

      // Saved bank accounts were compared with no (or an older) name; compare again.
      if (verifiedName !== user.verifiedName) {
        const saved = await t
          .select({ id: schema.payoutDestinations.id, name: schema.payoutDestinations.accountName })
          .from(schema.payoutDestinations)
          .where(
            and(
              eq(schema.payoutDestinations.userId, result.userId),
              isNull(schema.payoutDestinations.removedAt),
            ),
          );
        for (const d of saved) {
          await t
            .update(schema.payoutDestinations)
            .set({ nameMatch: compareNames(d.name, verifiedName) })
            .where(eq(schema.payoutDestinations.id, d.id));
        }
      }

      await t.insert(schema.auditLog).values({
        id: uuidv7(),
        actorId: null,
        action: 'kyc.result_applied',
        objectType: 'user',
        objectId: result.userId,
        before: { tier: user.tier, kycStatus: user.kycStatus, ageStatus: user.ageStatus },
        after: { ...next, provider: result.provider, reference: result.reference },
      });
      await t.insert(schema.outboxEvents).values({
        id: uuidv7(),
        type: 'kyc.result',
        subjectId: result.userId,
        payload: { userId: result.userId, outcome: next.kycStatus, tier: next.tier },
      });
    };
    await (tx ? run(tx) : db.transaction(run));
  }
}
