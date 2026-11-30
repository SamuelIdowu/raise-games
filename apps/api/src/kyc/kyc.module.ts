import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { WalletModule } from '../wallet/wallet.module';
import { KycController, KycWebhooksController } from './kyc.controller';
import { KYC_LIVE_PROVIDER, KYC_PROVIDER, KycService } from './kyc.service';
import { MockKycAdapter } from './mock-kyc.adapter';
import { MonnifyKycAdapter } from './monnify-kyc.adapter';
import { env } from '../config/env.instance';
import { MonnifyClient } from '../wallet/monnify/monnify.client';

export { KYC_LIVE_PROVIDER, KYC_PROVIDER };

/**
 * Identity checks (audit B31, Sprint 20). The KYC vendor is an open owner decision: its
 * adapter is bound to `KYC_PROVIDER` here in place of the mock.
 */
@Module({
  imports: [AuthModule, WalletModule],
  controllers: [KycController, KycWebhooksController],
  providers: [
    KycService,
    MockKycAdapter,
    { provide: KYC_PROVIDER, useExisting: MockKycAdapter },
    {
      // Sprint 23: Monnify verification, registered when MONNIFY_* is fully configured. It
      // is used only where the `live_kyc_provider` flag is on for the player's state
      // (KycService.providerFor); everywhere else the mock answers, as payments do.
      provide: KYC_LIVE_PROVIDER,
      useFactory: () => {
        const c = {
          baseUrl: env.MONNIFY_BASE_URL,
          apiKey: env.MONNIFY_API_KEY,
          secretKey: env.MONNIFY_SECRET_KEY,
        };
        const complete =
          Boolean(c.baseUrl && c.apiKey && c.secretKey) &&
          Boolean(env.MONNIFY_CONTRACT_CODE && env.MONNIFY_WALLET_ACCOUNT);
        return complete
          ? new MonnifyKycAdapter(
              new MonnifyClient(c as { baseUrl: string; apiKey: string; secretKey: string }),
            )
          : null;
      },
    },
  ],
  exports: [KycService, KYC_PROVIDER],
})
export class KycModule {}
