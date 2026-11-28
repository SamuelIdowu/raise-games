import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { WalletModule } from '../wallet/wallet.module';
import { KycController, KycWebhooksController } from './kyc.controller';
import { KYC_PROVIDER, KycService } from './kyc.service';
import { MockKycAdapter } from './mock-kyc.adapter';

export { KYC_PROVIDER };

/**
 * Identity checks (audit B31, Sprint 20). The KYC vendor is an open owner decision: its
 * adapter is bound to `KYC_PROVIDER` here in place of the mock.
 */
@Module({
  imports: [AuthModule, WalletModule],
  controllers: [KycController, KycWebhooksController],
  providers: [KycService, MockKycAdapter, { provide: KYC_PROVIDER, useExisting: MockKycAdapter }],
  exports: [KycService, KYC_PROVIDER],
})
export class KycModule {}
