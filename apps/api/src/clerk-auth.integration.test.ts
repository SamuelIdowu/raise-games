/**
 * Clerk email/Google sign-in beside phone OTP: account creation, repeat sign-in, races,
 * linking to a confirmed email, the closed-beta invite gate, and erasure. Clerk itself is
 * replaced by a fake gateway; everything from the token's identity onward is real.
 * Needs Postgres and Redis.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Test, type TestingModule } from '@nestjs/testing';
import { eq, inArray } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';

import { db, schema } from './db/client';
import { AuthModule } from './auth/auth.module';
import { AuthService } from './auth/auth.service';
import { AccountService } from './auth/account.service';
import { ClerkAuthService, CLERK_COPY } from './auth/clerk-auth.service';
import { CLERK_GATEWAY, type ClerkGateway, type ClerkIdentity } from './auth/clerk.gateway';
import { maskPhone, NO_PHONE } from './moderation/admin.service';
import { ensureRedis } from './cache/redis';
import { generateInviteCode } from './beta/invites';
import { retryOnDeadlock } from './test-fixtures/retry';

/** Tokens are "tok:<clerkUserId>"; identities are registered per test. */
class FakeClerk implements ClerkGateway {
  enabled = true;
  readonly identities = new Map<string, ClerkIdentity>();
  readonly deleted: string[] = [];
  async identify(token: string) {
    return this.identities.get(token.replace(/^tok:/, '')) ?? null;
  }
  async deleteUser(clerkUserId: string) {
    this.deleted.push(clerkUserId);
  }
}

describe('Clerk sign-in', () => {
  let moduleRef: TestingModule;
  let clerkAuth: ClerkAuthService;
  let auth: AuthService;
  let account: AccountService;
  const fake = new FakeClerk();
  const run = Date.now().toString(36);
  let n = 0;
  const codeIds: string[] = [];
  const meta = { ip: '10.77.0.1', userAgent: 'test' };

  /** A fresh Clerk identity; returns its token. */
  function identity(opts: { email?: string | null; verified?: boolean } = {}) {
    const clerkUserId = `user_${run}_${n++}`;
    fake.identities.set(clerkUserId, {
      clerkUserId,
      email: opts.email === undefined ? `${clerkUserId}@example.test` : opts.email,
      emailVerified: opts.verified ?? true,
    });
    return { clerkUserId, token: `tok:${clerkUserId}` };
  }

  const userIds = new Set<string>();
  async function userByClerk(clerkUserId: string) {
    const [u] = await db
      .select()
      .from(schema.users)
      .where(eq(schema.users.clerkUserId, clerkUserId));
    if (u) userIds.add(u.id);
    return u;
  }

  beforeAll(async () => {
    await ensureRedis();
    moduleRef = await Test.createTestingModule({ imports: [AuthModule] })
      .overrideProvider(CLERK_GATEWAY)
      .useValue(fake)
      .compile();
    clerkAuth = moduleRef.get(ClerkAuthService);
    auth = moduleRef.get(AuthService);
    account = moduleRef.get(AccountService);
    // This file's own module instance; the shared beta flag row is never touched.
    vi.spyOn(auth, 'gate').mockResolvedValue(false);
  });

  afterAll(async () => {
    const ids = [...userIds];
    const step = (fn: () => Promise<unknown>) => retryOnDeadlock(fn);
    if (ids.length) {
      await step(() => db.delete(schema.auditLog).where(inArray(schema.auditLog.actorId, ids)));
      await step(() =>
        db.delete(schema.inviteRedemptions).where(inArray(schema.inviteRedemptions.userId, ids)),
      );
      await step(() => db.delete(schema.sessions).where(inArray(schema.sessions.userId, ids)));
      await step(() => db.delete(schema.users).where(inArray(schema.users.id, ids)));
    }
    if (codeIds.length) {
      await step(() =>
        db.delete(schema.inviteCodes).where(inArray(schema.inviteCodes.id, codeIds)),
      );
    }
    await moduleRef?.close();
  });

  it('creates an email account at tier 0 with no phone, and signs the same player in again', async () => {
    const { clerkUserId, token } = identity();
    const first = await clerkAuth.signIn(token, meta);
    expect(first.accessToken).toBeTruthy();
    expect(first.refreshToken).toBeTruthy();

    const user = await userByClerk(clerkUserId);
    expect(user).toMatchObject({
      phone: null,
      email: `${clerkUserId}@example.test`,
      identityTier: 'tier0_unverified',
    });
    expect(user!.emailVerifiedAt).not.toBeNull();

    await clerkAuth.signIn(token, meta);
    const rows = await db
      .select({ id: schema.users.id })
      .from(schema.users)
      .where(eq(schema.users.clerkUserId, clerkUserId));
    expect(rows).toHaveLength(1);

    // The RAISE session works like an OTP one: refresh rotates it.
    expect(await auth.refreshSession(first.refreshToken)).not.toBeNull();

    const me = await auth.me(user!.id);
    expect(me).toMatchObject({ phone: null, signInMethods: ['clerk'] });
  });

  it('refuses a token Clerk does not accept, and an unconfirmed email', async () => {
    await expect(clerkAuth.signIn('tok:nobody', meta)).rejects.toMatchObject({ status: 401 });

    const { token } = identity({ verified: false });
    await expect(clerkAuth.signIn(token, meta)).rejects.toMatchObject({
      response: { code: 'email_unverified', message: CLERK_COPY.emailUnverified },
    });
    const noEmail = identity({ email: null });
    await expect(clerkAuth.signIn(noEmail.token, meta)).rejects.toMatchObject({ status: 401 });
  });

  it('two first sign-ins at once create one account', async () => {
    const { clerkUserId, token } = identity();
    const results = await Promise.all([
      clerkAuth.signIn(token, meta),
      clerkAuth.signIn(token, meta),
    ]);
    expect(results.every((r) => r.accessToken)).toBe(true);
    const rows = await db
      .select({ id: schema.users.id })
      .from(schema.users)
      .where(eq(schema.users.clerkUserId, clerkUserId));
    expect(rows).toHaveLength(1);
    userIds.add(rows[0]!.id);
  });

  it('links to the phone account that confirmed the same email, but not to an unconfirmed one', async () => {
    const confirmedId = uuidv7();
    const email = `linked_${run}@example.test`;
    await db.insert(schema.users).values({
      id: confirmedId,
      phone: `+23493${Date.now().toString().slice(-8)}`,
      email,
      emailVerifiedAt: new Date(),
    });
    userIds.add(confirmedId);
    const linked = identity({ email });
    await clerkAuth.signIn(linked.token, meta);
    const [row] = await db.select().from(schema.users).where(eq(schema.users.id, confirmedId));
    expect(row!.clerkUserId).toBe(linked.clerkUserId);
    expect(row!.identityTier).toBe('tier1_phone_verified');
    expect(await auth.me(confirmedId)).toMatchObject({ signInMethods: ['phone', 'clerk'] });

    const unconfirmedId = uuidv7();
    const other = `unconfirmed_${run}@example.test`;
    await db.insert(schema.users).values({
      id: unconfirmedId,
      phone: `+23492${Date.now().toString().slice(-8)}`,
      email: other,
    });
    userIds.add(unconfirmedId);
    const stranger = identity({ email: other });
    await clerkAuth.signIn(stranger.token, meta);
    const [untouched] = await db
      .select()
      .from(schema.users)
      .where(eq(schema.users.id, unconfirmedId));
    expect(untouched!.clerkUserId).toBeNull();
    const created = await userByClerk(stranger.clerkUserId);
    expect(created!.id).not.toBe(unconfirmedId);
  });

  it('one account per confirmed email: a second Clerk user with the same address is refused', async () => {
    const email = `dupe_${run}@example.test`;
    const first = identity({ email });
    await clerkAuth.signIn(first.token, meta);
    const owner = await userByClerk(first.clerkUserId);

    // Same address, different Clerk user (say Google after an email code).
    const second = identity({ email });
    await expect(clerkAuth.signIn(second.token, meta)).rejects.toMatchObject({
      status: 409,
      response: { code: 'email_in_use', message: CLERK_COPY.emailInUse },
    });
    expect(await userByClerk(second.clerkUserId)).toBeUndefined();

    // The database refuses it too, whatever the case.
    await expect(
      db.insert(schema.users).values({
        id: uuidv7(),
        email: email.toUpperCase(),
        emailVerifiedAt: new Date(),
      }),
    ).rejects.toMatchObject({ cause: { constraint: 'users_verified_email_uq' } });

    // The first player still signs in.
    await expect(clerkAuth.signIn(first.token, meta)).resolves.toHaveProperty('accessToken');
    expect(owner).toBeDefined();
  });

  it('closed beta: a new email account needs an invite, redeemed with the account', async () => {
    const gate = vi.spyOn(auth, 'gate').mockResolvedValue(true);
    try {
      const refused = identity();
      await expect(clerkAuth.signIn(refused.token, meta)).rejects.toMatchObject({
        response: { code: 'invite_required' },
      });
      expect(await userByClerk(refused.clerkUserId)).toBeUndefined();

      const codeId = uuidv7();
      const code = generateInviteCode();
      await db
        .insert(schema.inviteCodes)
        .values({ id: codeId, code, cohort: `clerk_${run}`, maxUses: 1 });
      codeIds.push(codeId);

      const invited = identity();
      await clerkAuth.signIn(invited.token, meta, code.toLowerCase());
      const user = await userByClerk(invited.clerkUserId);
      expect(user).toBeDefined();
      const [redemption] = await db
        .select()
        .from(schema.inviteRedemptions)
        .where(eq(schema.inviteRedemptions.userId, user!.id));
      expect(redemption?.codeId).toBe(codeId);

      // Existing accounts are never locked out by the gate.
      await expect(clerkAuth.signIn(invited.token, meta)).resolves.toHaveProperty('accessToken');
    } finally {
      gate.mockResolvedValue(false);
    }
  });

  it('erasing an email account unlinks it, deletes the Clerk user, and keeps no phone fingerprint', async () => {
    const { clerkUserId, token } = identity();
    await clerkAuth.signIn(token, meta);
    const user = await userByClerk(clerkUserId);
    const username = `clerk_${run}_${n}`;
    await db
      .update(schema.users)
      .set({ displayName: username })
      .where(eq(schema.users.id, user!.id));

    await expect(account.deleteAccount(user!.id, username)).resolves.toEqual({ deleted: true });

    const [row] = await db.select().from(schema.users).where(eq(schema.users.id, user!.id));
    expect(row).toMatchObject({ phone: null, clerkUserId: null, email: null });
    expect(row!.deletedAt).not.toBeNull();
    expect(fake.deleted).toContain(clerkUserId);
    const deletion = (
      await db.select().from(schema.auditLog).where(eq(schema.auditLog.action, 'account.deleted'))
    ).find((a) => a.objectId === user!.id);
    expect(deletion).toBeDefined();
    expect((deletion!.after as { phoneFingerprint: unknown }).phoneFingerprint).toBeNull();
  });

  it('is off when Clerk is not configured', async () => {
    const off = new ClerkAuthService(auth, { ...fake, enabled: false } as ClerkGateway);
    await expect(off.signIn('tok:any', meta)).rejects.toMatchObject({ status: 404 });
  });

  it('staff screens show a label instead of a phone for email accounts', () => {
    expect(maskPhone(null)).toBe(NO_PHONE);
    expect(maskPhone('+2348012345678')).toBe('+234 *** *** 5678');
  });
});
