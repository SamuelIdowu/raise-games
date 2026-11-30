import { Logger, Module, OnModuleInit } from '@nestjs/common';
import { env } from '../config/env.instance';
import { AuthModule } from '../auth/auth.module';
import { LedgerJobs } from '../ledger/ledger.jobs';
import { LedgerService } from '../ledger/ledger.service';
import { OutboxRelay } from '../realtime/outbox-relay';
import { RealtimeCoreModule } from '../realtime/realtime-core.module';
import { FlagsService } from './flags.service';
import { MockProviderAdapter } from './mock-provider.adapter';
import { type MonnifyConfig, MonnifyAdapter } from './monnify/monnify.adapter';
import { ProviderRegistry } from './provider.registry';
import { AdminWalletController } from './admin-wallet.controller';
import { DepositsService } from './deposits.service';
import { MoneyAdminService } from './money-admin.service';
import { PayoutsService } from './payouts.service';
import { WithdrawalsService } from './withdrawals.service';
import { ReconciliationService } from './reconciliation.service';
import { WalletAccountController } from './wallet-account.controller';
import { WalletAccountService } from './wallet-account.service';
import { LimitsController, WebhooksController } from './wallet.controller';
import { WALLET_EVENT_TYPES, WalletService } from './wallet.service';

/**
 * Sprint 13: ledger, wallet provider port, stake limits, responsible-gaming settings.
 * Sprint 18: player wallet reads and the payout (dispute-window) job.
 * Sprint 19: deposits, bank accounts, withdrawals and the admin money console.
 */
@Module({
  imports: [AuthModule, RealtimeCoreModule],
  controllers: [
    WebhooksController,
    LimitsController,
    WalletAccountController,
    AdminWalletController,
  ],
  providers: [
    LedgerService,
    LedgerJobs,
    FlagsService,
    MockProviderAdapter,
    ProviderRegistry,
    WalletService,
    ReconciliationService,
    PayoutsService,
    WalletAccountService,
    WithdrawalsService,
    DepositsService,
    MoneyAdminService,
  ],
  exports: [
    LedgerService,
    FlagsService,
    ProviderRegistry,
    WalletService,
    ReconciliationService,
    PayoutsService,
    WithdrawalsService,
  ],
})
export class WalletModule implements OnModuleInit {
  private readonly logger = new Logger(WalletModule.name);

  constructor(
    private readonly relay: OutboxRelay,
    private readonly wallet: WalletService,
    private readonly registry: ProviderRegistry,
    private readonly ledger: LedgerService,
  ) {}

  /** Holds and settlement are an outbox consumer with their own delivery state. */
  onModuleInit(): void {
    // Sprint 22: Monnify registers only when fully configured; the registry still uses it
    // only where `live_wallet_provider` is on for the player's state.
    const m = {
      baseUrl: env.MONNIFY_BASE_URL,
      apiKey: env.MONNIFY_API_KEY,
      secretKey: env.MONNIFY_SECRET_KEY,
      contractCode: env.MONNIFY_CONTRACT_CODE,
      walletAccount: env.MONNIFY_WALLET_ACCOUNT,
    };
    if (Object.values(m).every(Boolean)) {
      this.registry.registerLive(new MonnifyAdapter(this.ledger, m as MonnifyConfig));
      this.logger.log(`Monnify adapter registered (${m.baseUrl})`);
    } else if (Object.values(m).some(Boolean)) {
      this.logger.warn('Some MONNIFY_* settings are set but not all; Monnify is not registered');
    }

    this.relay.register({
      name: 'wallet',
      matches: (type) => (WALLET_EVENT_TYPES as readonly string[]).includes(type),
      handle: (event) => this.wallet.handle(event),
    });
  }
}
