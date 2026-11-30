import { Injectable, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { z } from 'zod';
import { SIGNATURE_HEADER, verifySignature } from '../wallet/webhook-signature';
import type { KycCallback, KycProviderPort, KycSession } from './kyc-provider.port';

const mockCallback = z.object({
  id: z.string().min(1).max(200),
  type: z.literal('kyc.completed'),
  data: z.object({
    reference: z.string().min(1).max(200),
    outcome: z.enum(['verified', 'rejected']),
    ageVerified: z.boolean().nullable(),
    verifiedName: z.string().trim().min(2).max(120).nullable().optional(),
  }),
});

/**
 * Mock KYC provider (audit B31, Sprint 20). Returns a deterministic session and never
 * contacts anyone. Results arrive as mock webhooks signed with the platform's own scheme
 * and the test-only MOCK_PROVIDER_WEBHOOK_SECRET (refused in production), so the whole
 * start → callback → tier path runs in tests and on staging.
 */
@Injectable()
export class MockKycAdapter implements KycProviderPort {
  readonly name = 'mock';

  async start(input: { key: string; userId: string }): Promise<KycSession> {
    return { reference: `mock-kyc-${input.key}`, url: null };
  }

  verifyCallback(
    rawBody: string,
    headers: Record<string, string | string[] | undefined>,
  ): KycCallback {
    const secret = process.env.MOCK_PROVIDER_WEBHOOK_SECRET;
    if (!secret) throw new NotFoundException();
    const raw = headers[SIGNATURE_HEADER];
    const check = verifySignature(secret, rawBody, Array.isArray(raw) ? raw[0] : raw);
    if (!check.ok) throw new UnauthorizedException(`Invalid webhook signature (${check.reason})`);
    let parsed: z.infer<typeof mockCallback>;
    try {
      parsed = mockCallback.parse(JSON.parse(rawBody));
    } catch {
      throw new UnauthorizedException('Malformed webhook body');
    }
    return {
      eventId: parsed.id,
      eventType: parsed.type,
      payload: parsed,
      reference: parsed.data.reference,
      outcome: parsed.data.outcome,
      ageVerified: parsed.data.ageVerified,
      verifiedName: parsed.data.verifiedName ?? null,
    };
  }
}
