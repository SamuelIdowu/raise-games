import {
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  UnauthorizedException,
  ForbiddenException,
} from '@nestjs/common';
import { and, eq, isNotNull, isNull, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { db, schema } from '../db/client';
import { INVITE_COPY, redeemInvite } from '../beta/invites';
import { AuthService } from './auth.service';
import { CLERK_GATEWAY, type ClerkGateway, type ClerkIdentity } from './clerk.gateway';
import { confirmedEmailOwner, EMAIL_IN_USE, isConfirmedEmailConflict } from './email-owner';

interface SessionMeta {
  deviceId?: string;
  userAgent?: string;
  ip?: string;
}

export const CLERK_COPY = {
  emailUnverified: 'Confirm your email address first, then sign in again.',
  emailInUse:
    'This email already belongs to a RAISE account. Sign in the way you did before (Google, email code or phone).',
} as const;

type UserRow = typeof schema.users.$inferSelect;

function isUniqueViolation(error: unknown): boolean {
  for (
    let e = error as { code?: unknown; cause?: unknown } | undefined;
    e;
    e = e.cause as typeof e
  ) {
    if (e.code === '23505') return true;
  }
  return false;
}

function emailInUse(): ConflictException {
  return new ConflictException({ code: EMAIL_IN_USE.code, message: CLERK_COPY.emailInUse });
}

/**
 * Email-code and Google sign-in through Clerk, beside phone OTP (owner decision 2026-11-28).
 *
 * Clerk only proves who the player is. The API then issues its own session, the same access
 * and refresh tokens as the OTP flow, so guards, WebSockets, refresh and logout work the same
 * whichever way the player signed in.
 *
 * Players who sign up here have no phone: they start at identity tier 0, and
 * one-account-per-phone does not apply to them (accepted trade-off).
 */
@Injectable()
export class ClerkAuthService {
  constructor(
    private readonly auth: AuthService,
    @Inject(CLERK_GATEWAY) private readonly clerk: ClerkGateway,
  ) {}

  get enabled(): boolean {
    return this.clerk.enabled;
  }

  async signIn(
    token: string,
    meta: SessionMeta,
    inviteCode?: string | null,
  ): Promise<{ accessToken: string; refreshToken: string }> {
    if (!this.clerk.enabled) throw new NotFoundException();

    const identity = await this.clerk.identify(token);
    if (!identity) {
      await this.auth.audit('identity.clerk_failed', { ip: meta.ip, meta: { reason: 'token' } });
      throw new UnauthorizedException('Sign-in expired. Try again.');
    }
    if (!identity.email || !identity.emailVerified) {
      throw new UnauthorizedException({
        code: 'email_unverified',
        message: CLERK_COPY.emailUnverified,
      });
    }

    const user = await this.findOrCreate(identity, meta, inviteCode);
    if (!user) throw new UnauthorizedException('This account is no longer available.');

    await this.auth.audit('identity.login', {
      actorId: user.id,
      objectId: user.id,
      ip: meta.ip,
      meta: { method: 'clerk' },
    });
    return this.auth.createSession(user.id, meta);
  }

  private async findOrCreate(
    identity: ClerkIdentity,
    meta: SessionMeta,
    inviteCode?: string | null,
  ): Promise<UserRow | null> {
    const existing = await this.byClerkId(identity.clerkUserId);
    if (existing) return existing.deletedAt ? null : existing;

    const linked = await this.linkByVerifiedEmail(identity);
    if (linked) return linked;

    // One account per confirmed email: Clerk can give the same address a second user id
    // (say, email code first, Google later). That must not open a second RAISE account.
    if (identity.email && (await confirmedEmailOwner(identity.email))) throw emailInUse();

    // A new account. Closed beta: the invite is checked first and redeemed in the same
    // transaction that creates the account, as in the OTP flow.
    const gated = await this.auth.gate();
    if (gated) await this.auth.assertInvite(inviteCode, meta.ip);

    const id = uuidv7();
    const now = new Date();
    const inserted = await this.insertOrRefuse(() =>
      db.transaction(async (tx) => {
        const rows = await tx
          .insert(schema.users)
          .values({
            id,
            clerkUserId: identity.clerkUserId,
            email: identity.email,
            emailVerifiedAt: now,
            identityTier: 'tier0_unverified',
          })
          // Two first sign-ins for the same Clerk user can race; the unique index picks one.
          .onConflictDoNothing({ target: schema.users.clerkUserId })
          .returning({ id: schema.users.id });
        if (rows.length > 0 && gated && !(await redeemInvite(tx, inviteCode ?? '', id)))
          throw new ForbiddenException({ code: 'invite_invalid', message: INVITE_COPY.invalid });
        return rows;
      }),
    );

    if (inserted.length === 0) {
      const winner = await this.byClerkId(identity.clerkUserId);
      return winner && !winner.deletedAt ? winner : null;
    }

    await this.auth.audit('identity.user_created', {
      actorId: id,
      objectId: id,
      ip: meta.ip,
      meta: { method: 'clerk', userAgent: meta.userAgent ?? null, deviceId: meta.deviceId ?? null },
    });
    return this.byClerkId(identity.clerkUserId);
  }

  /**
   * A player who already confirmed this email in RAISE (notification email, Sprint 11) gets
   * Clerk attached to that account instead of a second account. Only a confirmed address
   * links, and only when exactly one active account has it, so nobody can claim an account
   * by adding someone else's unconfirmed email.
   */
  private async linkByVerifiedEmail(identity: ClerkIdentity): Promise<UserRow | null> {
    if (!identity.email) return null;
    const matches = await db
      .select({ id: schema.users.id })
      .from(schema.users)
      .where(
        and(
          sql`lower(${schema.users.email}) = ${identity.email}`,
          isNotNull(schema.users.emailVerifiedAt),
          isNull(schema.users.clerkUserId),
          isNull(schema.users.deletedAt),
        ),
      )
      .limit(2);
    const [match] = matches;
    if (!match || matches.length !== 1) return null;

    let updated: UserRow | undefined;
    try {
      [updated] = await db
        .update(schema.users)
        .set({ clerkUserId: identity.clerkUserId, updatedAt: new Date() })
        .where(and(eq(schema.users.id, match.id), isNull(schema.users.clerkUserId)))
        .returning();
    } catch (error) {
      // A parallel first sign-in already created an account for this Clerk user: use the
      // create path, whose conflict handling returns that account.
      if (isUniqueViolation(error)) return null;
      throw error;
    }
    if (!updated) return null;

    await this.auth.audit('identity.clerk_linked', {
      actorId: updated.id,
      objectId: updated.id,
      meta: { method: 'clerk' },
    });
    return updated;
  }

  /** A parallel sign-up that confirmed the same email first wins (users_verified_email_uq). */
  private async insertOrRefuse<T>(insert: () => Promise<T>): Promise<T> {
    try {
      return await insert();
    } catch (error) {
      if (isConfirmedEmailConflict(error)) {
        throw emailInUse();
      }
      throw error;
    }
  }

  private async byClerkId(clerkUserId: string): Promise<UserRow | null> {
    const [row] = await db
      .select()
      .from(schema.users)
      .where(eq(schema.users.clerkUserId, clerkUserId))
      .limit(1);
    return row ?? null;
  }
}
