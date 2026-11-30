import { Logger } from '@nestjs/common';
import { createClerkClient, verifyToken, type ClerkClient } from '@clerk/backend';
import { env } from '../config/env.instance';

/** Who Clerk says signed in. `email` is the primary address, lower-cased. */
export interface ClerkIdentity {
  clerkUserId: string;
  email: string | null;
  emailVerified: boolean;
}

/**
 * The two things the API needs from Clerk, behind an interface so tests use a fake and the
 * rest of the code never imports the SDK.
 */
export interface ClerkGateway {
  /** False when CLERK_SECRET_KEY is unset: the Clerk route is off and phone OTP is the only way in. */
  readonly enabled: boolean;
  /** Verifies a Clerk session token. Null when the token is missing, expired, forged or for another site. */
  identify(token: string): Promise<ClerkIdentity | null>;
  deleteUser(clerkUserId: string): Promise<void>;
}

export const CLERK_GATEWAY = Symbol('CLERK_GATEWAY');

/** Web origins allowed to have issued the token (its `azp` claim). */
export function clerkAuthorizedParties(): string[] {
  return (env.CLERK_AUTHORIZED_PARTIES ?? env.WEB_ORIGIN)
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);
}

export class ClerkBackendGateway implements ClerkGateway {
  private readonly logger = new Logger(ClerkBackendGateway.name);
  private readonly client: ClerkClient | null = env.CLERK_SECRET_KEY
    ? createClerkClient({ secretKey: env.CLERK_SECRET_KEY })
    : null;

  get enabled(): boolean {
    return this.client !== null;
  }

  async identify(token: string): Promise<ClerkIdentity | null> {
    if (!this.client) return null;
    let clerkUserId: string;
    try {
      const claims = await verifyToken(token, {
        secretKey: env.CLERK_SECRET_KEY,
        jwtKey: env.CLERK_JWT_KEY,
        authorizedParties: clerkAuthorizedParties(),
      });
      clerkUserId = claims.sub;
    } catch (error) {
      // Expected for expired or tampered tokens; logged without the token itself.
      this.logger.warn(`Clerk token rejected: ${(error as Error).message}`);
      return null;
    }

    const user = await this.client.users.getUser(clerkUserId);
    const primary = user.emailAddresses.find((e) => e.id === user.primaryEmailAddressId);
    return {
      clerkUserId: user.id,
      email: primary?.emailAddress.trim().toLowerCase() ?? null,
      emailVerified: primary?.verification?.status === 'verified',
    };
  }

  async deleteUser(clerkUserId: string): Promise<void> {
    if (!this.client) return;
    await this.client.users.deleteUser(clerkUserId);
  }
}
