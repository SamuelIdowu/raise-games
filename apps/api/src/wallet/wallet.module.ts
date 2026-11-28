import { Module, OnModuleInit } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { LedgerJobs } from '../ledger/ledger.jobs';
import { LedgerService } from '../ledger/ledger.service';
import { OutboxRelay } from '../realtime/outbox-relay';
import { RealtimeCoreModule } from '../realtime/realtime-core.module';
import { FlagsService } from './flags.service';
import { MockProviderAdapter } from './mock-provider.adapter';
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
  constructor(
    private readonly relay: OutboxRelay,
    private readonly wallet: WalletService,
  ) {}

  /** Holds and settlement are an outbox consumer with their own delivery state. */
  onModuleInit(): void {
    this.relay.register({
      name: 'wallet',
      matches: (type) => (WALLET_EVENT_TYPES as readonly string[]).includes(type),
      handle: (event) => this.wallet.handle(event),
    });
  }
}
