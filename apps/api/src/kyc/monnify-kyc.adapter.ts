import { NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { MonnifyClient, MonnifyRejection } from '../wallet/monnify/monnify.client';
import type {
  KycCallback,
  KycDecision,
  KycProviderPort,
  KycSession,
  KycSubmission,
} from './kyc-provider.port';
import {
  MONNIFY_KYC_PATHS,
  bvnMatchRequest,
  decideBvnMatch,
  decideNinDetails,
} from './monnify-kyc.mapping';

/**
 * Sprint 23: identity checks through Monnify's verification APIs (owner decision
 * 2026-11-29). Synchronous: the player enters a BVN or NIN with their legal name and date of
 * birth, Monnify matches them, and KycService applies the answer at once. There is no hosted
 * flow and no callback, so `start` and `verifyCallback` are not used.
 *
 * Registered in place of the mock when every MONNIFY_* setting is present (KycModule).
 */
export class MonnifyKycAdapter implements KycProviderPort {
  readonly name = 'monnify';

  constructor(private readonly client: MonnifyClient) {}

  async start(): Promise<KycSession> {
    throw new NotFoundException('Use the identity form; Monnify checks are immediate.');
  }

  verifyCallback(): KycCallback {
    throw new NotFoundException();
  }

  async verifyNow(input: KycSubmission): Promise<KycDecision> {
    try {
      if (input.idType === 'bvn') {
        const body = await this.client.call(
          'POST',
          MONNIFY_KYC_PATHS.bvnMatch,
          bvnMatchRequest(input),
        );
        return decideBvnMatch(body, input);
      }
      const body = await this.client.call('POST', MONNIFY_KYC_PATHS.ninDetails, {
        nin: input.idNumber,
      });
      return decideNinDetails(body, input);
    } catch (error) {
      // Monnify said no to the number itself (unknown BVN/NIN): a rejection the player can fix.
      if (error instanceof MonnifyRejection && error.httpStatus < 500) {
        return {
          outcome: 'rejected',
          verifiedName: null,
          reason: `We could not verify that ${input.idType.toUpperCase()}. Check the number and try again.`,
        };
      }
      // Network or provider failure: not the player's fault, and not a rejection.
      throw new ServiceUnavailableException(
        'Identity checks are unavailable right now. Please try again shortly.',
      );
    }
  }
}
