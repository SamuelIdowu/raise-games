import { Injectable, NotFoundException } from '@nestjs/common';
import {
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  ServiceUnavailableException,
} from '@nestjs/common';
import { hash, verify } from 'argon2';
import { v7 as uuidv7 } from 'uuid';
import { eq, and, isNull, ne, sql } from 'drizzle-orm';
import { db, schema } from '../db/client';
import { env } from '../config/env.instance';
import { JwtService } from '@nestjs/jwt';
import { normalizeNigerianPhone, usernameError } from '@raise/schemas';
import { ensureRedis, redis } from '../cache/redis';
import {
  buildRefreshToken,
  isSessionExpired,
  maskPhone,
  parseRefreshToken,
  parseTtl,
  randomCode,
  resolveFamilyId,
} from './auth.utils';
import { SmsNotAllowlistedError } from './sms.factory';
import { SmsService } from './sms.service';
import type { UpdateMe } from './auth.schemas';
import { enforceRateLimit } from '../shared/rate-limit';
import {
  BAD_INVITE_LIMIT,
  INVITE_COPY,
  inviteOnly,
  inviteUsable,
  redeemInvite,
} from '../beta/invites';

interface PendingOtp {
  codeHash: string;
}

interface SessionMeta {
  deviceId?: string;
  userAgent?: string;
  ip?: string;
}

const OTP_TTL_MS = 5 * 60 * 1000;
const OTP_MAX_ATTEMPTS = 5;
const OTP_RESEND_COOLDOWN_MS = 30 * 1000;
const MAX_REQUESTS_PER_PHONE = 5;
const MAX_REQUESTS_PER_IP = 20;
const WINDOW_MS = 10 * 60 * 1000;

const pendingKey = (phone: string) => `otp:pending:${phone}`;
const resendKey = (phone: string) => `otp:resend:${phone}`;
const attemptsKey = (phone: string) => `otp:attempts:${phone}`;
const phoneRateKey = (phone: string) => `otp:rate:phone:${phone}`;
const ipRateKey = (ip: string) => `otp:rate:ip:${ip}`;

@Injectable()
export class AuthService {
  constructor(
    private readonly jwt: JwtService,
    private readonly sms: SmsService,
  ) {}

  async requestOtp(
    rawPhone: string,
    ip: string,
    userAgent?: string,
    inviteCode?: string | null,
  ): Promise<{ resendAfterSeconds: number }> {
    const phone = this.normalize(rawPhone);

    await this.withRedis(async () => {
      await this.assertResendAllowed(phone);
      await this.bumpRate(phoneRateKey(phone), MAX_REQUESTS_PER_PHONE);
      await this.bumpRate(ipRateKey(ip), MAX_REQUESTS_PER_IP);
    });

    // Closed beta (Sprint 16): a new number needs a usable invite before any SMS is sent.
    if (await this.inviteRequiredFor(phone)) await this.assertInvite(inviteCode, ip);

    const code = env.OTP_MOCK_ENABLED ? '000000' : randomCode();
    const codeHash = await hash(code);
    const entry: PendingOtp = { codeHash };

    await this.withRedis(async () => {
      await redis.set(pendingKey(phone), JSON.stringify(entry), 'PX', OTP_TTL_MS);
      await redis.set(resendKey(phone), '1', 'PX', OTP_RESEND_COOLDOWN_MS);
      await redis.del(attemptsKey(phone)); // a new code gets a fresh attempt budget
    });

    try {
      await this.sms.sendOtp(phone, code);
    } catch (error) {
      if (error instanceof SmsNotAllowlistedError) {
        // Staging only: tell testers plainly instead of a generic outage message.
        throw new ForbiddenException('This number is not enabled for SMS on staging');
      }
      throw new ServiceUnavailableException('Could not send verification code');
    }

    await this.audit('identity.otp_requested', {
      objectId: maskPhone(phone),
      ip,
      meta: { provider: env.SMS_PROVIDER, userAgent: userAgent ?? null },
    });

    return { resendAfterSeconds: OTP_RESEND_COOLDOWN_MS / 1000 };
  }

  async hasPendingOtp(rawPhone: string): Promise<boolean> {
    const phone = this.normalize(rawPhone);
    return this.withRedis(async () => (await redis.exists(pendingKey(phone))) > 0);
  }

  async verifyOtp(
    rawPhone: string,
    code: string,
    meta: SessionMeta,
    inviteCode?: string | null,
  ): Promise<{ accessToken: string; refreshToken: string } | null> {
    const phone = this.normalize(rawPhone);
    const key = pendingKey(phone);

    // Closed beta: check the invite before the OTP code is spent, so a bad invite does not
    // cost the player their code. It is redeemed atomically when the account is created.
    const gated = await this.inviteRequiredFor(phone);
    if (gated) await this.assertInvite(inviteCode, meta.ip);

    const outcome = await this.withRedis(async () => {
      const raw = await redis.get(key);
      if (!raw) return { status: 'missing' as const };

      const entry = JSON.parse(raw) as PendingOtp;
      // Claim an attempt atomically *before* checking the code. A read-modify-write of a
      // counter in the entry let parallel guesses all read the same count, so the cap
      // could be bypassed by sending many guesses at once.
      const used = await redis.incr(attemptsKey(phone));
      if (used === 1) await redis.pexpire(attemptsKey(phone), OTP_TTL_MS);
      if (used > OTP_MAX_ATTEMPTS) {
        await redis.del(key, attemptsKey(phone));
        return { status: 'locked' as const };
      }

      const ok = env.OTP_MOCK_ENABLED ? code === '000000' : await verify(entry.codeHash, code);
      if (!ok) return { status: 'invalid' as const };

      await redis.del(key, attemptsKey(phone));
      return { status: 'ok' as const };
    });

    if (outcome.status !== 'ok') {
      await this.audit('identity.otp_failed', {
        objectId: maskPhone(phone),
        ip: meta.ip,
        meta: {
          reason: outcome.status,
          deviceId: meta.deviceId ?? null,
          userAgent: meta.userAgent ?? null,
        },
      });
      return null;
    }

    const user = await this.findOrCreateUser(phone, meta, gated ? (inviteCode ?? null) : undefined);
    if (!user) return null;

    await this.audit('identity.login', {
      actorId: user.id,
      objectId: user.id,
      ip: meta.ip,
    });

    return this.createSession(user.id, meta);
  }

  async refreshSession(
    refreshToken: string,
  ): Promise<{ accessToken: string; refreshToken: string } | null> {
    const parsed = parseRefreshToken(refreshToken);
    if (!parsed) return null;

    const found = await db
      .select()
      .from(schema.sessions)
      .where(eq(schema.sessions.id, parsed.sessionId))
      .limit(1);

    const session = found[0];
    if (!session) return null;

    const tokenMatches = await verify(session.refreshTokenHash, refreshToken);
    if (!tokenMatches) return null;

    const familyId = resolveFamilyId(session);

    // A rotated (revoked) token being presented is a reuse signal: revoke the whole chain.
    if (session.revokedAt) {
      await this.revokeFamily(familyId);
      await this.audit('identity.refresh_reuse_detected', {
        actorId: session.userId,
        objectId: session.id,
        meta: { familyId },
      });
      return null;
    }

    if (isSessionExpired(session.expiresAt)) return null;

    const rotated = await db
      .update(schema.sessions)
      .set({ revokedAt: new Date() })
      .where(and(eq(schema.sessions.id, session.id), isNull(schema.sessions.revokedAt)))
      .returning({ id: schema.sessions.id });

    // Concurrent refresh: another request already rotated this token → treat as reuse.
    if (rotated.length === 0) {
      await this.revokeFamily(familyId);
      return null;
    }

    return this.createSession(session.userId, {}, familyId);
  }

  async logoutByRefreshToken(refreshToken: string): Promise<boolean> {
    const parsed = parseRefreshToken(refreshToken);
    if (!parsed) return false;

    const [session] = await db
      .select()
      .from(schema.sessions)
      .where(eq(schema.sessions.id, parsed.sessionId))
      .limit(1);

    if (!session) return false;
    if (!(await verify(session.refreshTokenHash, refreshToken))) return false;
    if (session.revokedAt) return true; // already logged out — idempotent

    await this.revokeSession(session.id);
    await this.audit('identity.logout', { actorId: session.userId, objectId: session.id });
    return true;
  }

  async logoutAll(userId: string): Promise<number> {
    const revoked = await db
      .update(schema.sessions)
      .set({ revokedAt: new Date() })
      .where(and(eq(schema.sessions.userId, userId), isNull(schema.sessions.revokedAt)))
      .returning({ id: schema.sessions.id });

    await this.audit('identity.logout_all', {
      actorId: userId,
      objectId: userId,
      meta: { revoked: revoked.length },
    });
    return revoked.length;
  }

  /**
   * Whether `raw` can be this player's username: valid format and not held by anyone else
   * (case-insensitive; the player's own current name counts as available).
   */
  async usernameAvailability(
    userId: string,
    raw: string,
  ): Promise<{ username: string; available: boolean; reason: string | null }> {
    const username = raw.trim();
    const formatError = usernameError(username);
    if (formatError) return { username, available: false, reason: formatError };
    const taken = await db
      .select({ id: schema.users.id })
      .from(schema.users)
      .where(
        and(
          sql`lower(${schema.users.displayName}) = ${username.toLowerCase()}`,
          ne(schema.users.id, userId),
        ),
      )
      .limit(1);
    return taken.length
      ? { username, available: false, reason: 'That username is taken' }
      : { username, available: true, reason: null };
  }

  async updateMe(userId: string, data: UpdateMe) {
    if (data.displayName) {
      const check = await this.usernameAvailability(userId, data.displayName);
      if (!check.available) {
        throw new ConflictException({ code: 'username_taken', message: check.reason });
      }
    }
    try {
      await db
        .update(schema.users)
        .set({ ...data, updatedAt: new Date() })
        .where(eq(schema.users.id, userId));
    } catch (error) {
      // Two players claiming the same name at once: the unique index decides.
      if (pgCode(error) === '23505') {
        throw new ConflictException({ code: 'username_taken', message: 'That username is taken' });
      }
      throw error;
    }
    return this.me(userId);
  }

  async me(userId: string) {
    const user = await this.findUserById(userId);
    if (!user) throw new NotFoundException('User not found');
    return {
      id: user.id,
      phone: user.phone ? maskPhone(user.phone) : null,
      email: user.email,
      signInMethods: [
        ...(user.phone ? (['phone'] as const) : []),
        ...(user.clerkUserId ? (['clerk'] as const) : []),
      ],
      displayName: user.displayName,
      role: user.role,
      jurisdictionState: user.jurisdictionState,
      identityTier: user.identityTier,
      createdAt: user.createdAt,
    };
  }

  async findUserById(id: string) {
    if (!id) return null;
    const found = await db.select().from(schema.users).where(eq(schema.users.id, id)).limit(1);
    return found[0] ?? null;
  }

  async createSession(
    userId: string,
    meta: SessionMeta,
    familyId?: string,
  ): Promise<{ accessToken: string; refreshToken: string }> {
    const sessionId = uuidv7();
    const refreshToken = buildRefreshToken(sessionId);
    const refreshTokenHash = await hash(refreshToken);
    await db.insert(schema.sessions).values({
      id: sessionId,
      userId,
      familyId: familyId ?? sessionId,
      refreshTokenHash,
      deviceId: meta.deviceId,
      userAgent: meta.userAgent,
      ip: meta.ip,
      expiresAt: new Date(Date.now() + parseTtl(env.JWT_REFRESH_TTL)),
    });
    const accessToken = await this.jwt.signAsync(
      { sub: userId, sid: sessionId },
      { secret: env.JWT_ACCESS_SECRET, expiresIn: parseTtl(env.JWT_ACCESS_TTL) / 1000 },
    );
    return { accessToken, refreshToken };
  }

  private async revokeSession(sessionId: string): Promise<void> {
    await db
      .update(schema.sessions)
      .set({ revokedAt: new Date() })
      .where(and(eq(schema.sessions.id, sessionId), isNull(schema.sessions.revokedAt)));
  }

  private async revokeFamily(familyId: string): Promise<void> {
    await db
      .update(schema.sessions)
      .set({ revokedAt: new Date() })
      .where(and(eq(schema.sessions.familyId, familyId), isNull(schema.sessions.revokedAt)));
  }

  /**
   * The `beta.invite_only` flag. A method (not a direct call) so an integration test can
   * turn the gate on for its own module instance without flipping the shared flag row
   * under test files that run in parallel.
   */
  gate(): Promise<boolean> {
    return inviteOnly();
  }

  /** True when the beta gate is on and this number has no account yet. */
  private async inviteRequiredFor(phone: string): Promise<boolean> {
    if (!(await this.gate())) return false;
    const [existing] = await db
      .select({ id: schema.users.id })
      .from(schema.users)
      .where(eq(schema.users.phone, phone))
      .limit(1);
    // Existing accounts always sign in; the gate never locks anyone out.
    return !existing;
  }

  /**
   * Missing → "invite_required"; unusable → "invite_invalid" (never says whether the code
   * exists but is full or expired). Wrong codes are rate-limited per IP.
   */
  async assertInvite(inviteCode: string | null | undefined, ip?: string) {
    if (!inviteCode?.trim())
      throw new ForbiddenException({ code: 'invite_required', message: INVITE_COPY.required });
    if (!(await inviteUsable(inviteCode))) {
      await enforceRateLimit(
        `beta:invite:bad:${ip ?? 'unknown'}`,
        BAD_INVITE_LIMIT.max,
        BAD_INVITE_LIMIT.windowMs,
      );
      throw new ForbiddenException({ code: 'invite_invalid', message: INVITE_COPY.invalid });
    }
  }

  /**
   * `invite` is undefined when the beta gate does not apply; otherwise the code must be
   * redeemed in the same transaction that creates the account.
   */
  private async findOrCreateUser(phone: string, meta: SessionMeta, invite?: string | null) {
    const found = await db
      .select()
      .from(schema.users)
      .where(eq(schema.users.phone, phone))
      .limit(1);
    const existing = found[0];
    if (existing && !existing.deletedAt) return existing;
    if (existing?.deletedAt) return null; // banned/removed accounts cannot log in

    const id = uuidv7();
    // Two verifications for the same new phone can race here. The unique phone index
    // picks one winner; the loser reads the winner's row instead of failing with a 500.
    // Under the beta gate the invite is redeemed in the same transaction: a code that ran
    // out in the meantime rolls the account back.
    const inserted = await db.transaction(async (tx) => {
      const rows = await tx
        .insert(schema.users)
        .values({ id, phone })
        .onConflictDoNothing({ target: schema.users.phone })
        .returning({ id: schema.users.id });
      if (rows.length > 0 && invite !== undefined && !(await redeemInvite(tx, invite, id)))
        throw new ForbiddenException({ code: 'invite_invalid', message: INVITE_COPY.invalid });
      return rows;
    });
    if (inserted.length === 0) {
      const [winner] = await db
        .select()
        .from(schema.users)
        .where(eq(schema.users.phone, phone))
        .limit(1);
      return winner && !winner.deletedAt ? winner : null;
    }
    await this.audit('identity.user_created', {
      actorId: id,
      objectId: id,
      ip: meta.ip,
      meta: { userAgent: meta.userAgent ?? null, deviceId: meta.deviceId ?? null },
    });
    const created = await db.select().from(schema.users).where(eq(schema.users.id, id)).limit(1);
    return created[0] ?? null;
  }

  /** Also used by ClerkAuthService, so both sign-in methods write the same audit events. */
  async audit(
    action: string,
    data: { actorId?: string; objectId?: string; ip?: string; meta?: Record<string, unknown> },
  ): Promise<void> {
    try {
      await db.insert(schema.auditLog).values({
        id: uuidv7(),
        actorId: data.actorId,
        action,
        objectType: action.split('.')[0],
        objectId: data.objectId,
        after: data.meta,
        ip: data.ip,
      });
    } catch {
      // Audit must never break an auth flow.
    }
  }

  private normalize(rawPhone: string): string {
    const phone = normalizeNigerianPhone(rawPhone);
    if (!phone) throw new ForbiddenException('Invalid phone number');
    return phone;
  }

  private async withRedis<T>(fn: () => Promise<T>): Promise<T> {
    try {
      await ensureRedis();
      return await fn();
    } catch (error) {
      if (error instanceof HttpException) throw error;
      throw new ServiceUnavailableException('OTP service unavailable');
    }
  }

  private async bumpRate(key: string, max: number): Promise<void> {
    const count = await redis.incr(key);
    if (count === 1) await redis.pexpire(key, WINDOW_MS);
    if (count > max) {
      throw new HttpException('Too many requests', HttpStatus.TOO_MANY_REQUESTS);
    }
  }

  private async assertResendAllowed(phone: string): Promise<void> {
    const key = resendKey(phone);
    if ((await redis.exists(key)) === 0) return;
    const ttl = await redis.pttl(key);
    const seconds = ttl > 0 ? Math.ceil(ttl / 1000) : Math.ceil(OTP_RESEND_COOLDOWN_MS / 1000);
    throw new HttpException(
      `Wait ${seconds}s before requesting another code`,
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }
}

/** Postgres error code from a driver error, which drizzle may wrap in `cause`. */
function pgCode(error: unknown): string | undefined {
  for (
    let e = error as { code?: unknown; cause?: unknown } | undefined;
    e;
    e = e.cause as typeof e
  ) {
    if (typeof e.code === 'string') return e.code;
  }
  return undefined;
}
