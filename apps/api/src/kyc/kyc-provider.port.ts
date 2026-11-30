/**
 * KYC provider port (audit B31; TA "Identity tiers and a KYC provider port", Delivery Plan M3).
 *
 * Sprint 20: players start a check (`start`), the provider's signed callback comes back
 * through `verifyCallback`, and `KycService` applies it: identity tier (and so stake caps),
 * age status, and the verified legal name that bank account names are compared with.
 * The vendor is an open owner decision; a real adapter implements this interface and is
 * bound to `KYC_PROVIDER` instead of the mock.
 */
export interface KycProviderPort {
  readonly name: string;
  /**
   * Start a verification for a player. Returns the provider's session reference and, for
   * hosted flows, the URL the player opens. Idempotent on `key` (our session id).
   */
  start(input: { key: string; userId: string; level: KycLevel }): Promise<KycSession>;
  /**
   * Check a callback's signature over the raw body and translate it. Throws 401 on a bad
   * signature, 404 when no webhook secret is configured for this provider.
   */
  verifyCallback(
    rawBody: string,
    headers: Record<string, string | string[] | undefined>,
  ): KycCallback;
}

/** tier2: government ID plus selfie. tier3: tier2 plus proof of address or enhanced checks. */
export type KycLevel = 'tier2' | 'tier3';

export interface KycSession {
  reference: string;
  url: string | null;
}

/** A provider callback, translated. It names our session reference, never the player. */
export interface KycCallback {
  eventId: string;
  eventType: string;
  payload: unknown;
  reference: string;
  outcome: 'verified' | 'rejected';
  ageVerified: boolean | null;
  verifiedName: string | null;
}

/** A provider's final answer, after its callback signature has been verified. */
export interface KycResult {
  provider: string;
  reference: string;
  userId: string;
  level: KycLevel;
  outcome: 'verified' | 'rejected';
  /** Whether the check proved the player is at or above the minimum age (legal track). */
  ageVerified: boolean | null;
  /** Sprint 20: legal name from the identity document, when verified. */
  verifiedName?: string | null;
}
