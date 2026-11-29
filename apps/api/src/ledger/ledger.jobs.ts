import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Queue, Worker } from 'bullmq';
import Redis from 'ioredis';
import { env } from '../config/env.instance';
import { PayoutsService } from '../wallet/payouts.service';
import { ReconciliationService } from '../wallet/reconciliation.service';
import { WithdrawalsService } from '../wallet/withdrawals.service';
import { LedgerService } from './ledger.service';

export const LEDGER_QUEUE = 'ledger-checks';

/**
 * Nightly ledger invariant check (TA: "A nightly check confirms all ledger accounts net to
 * zero"; alert contract for M4: a `ledger.imbalance` error log line). The job scheduler is
 * keyed, so several API instances still produce one run. LEDGER_JOBS_DISABLED=true skips
 * it (tests call `LedgerService.checkInvariants` directly).
 *
 * Sprint 18: `payout-due` runs every 5 minutes and moves winnings whose dispute window
 * has closed from pending to available (`PayoutsService.releaseDue`).
 * Sprint 19: `withdrawals-dispatch` runs every minute and sends approved withdrawals that
 * were not sent at approval time (a crash in between).
 * Sprint 22: `withdrawals-status` (every 10 minutes) asks the provider about withdrawals
 * stuck in processing; `reconcile` (02:30 Lagos) runs the reconciliation report.
 */
@Injectable()
export class LedgerJobs implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(LedgerJobs.name);
  private queue: Queue | null = null;
  private worker: Worker | null = null;
  private connection: Redis | null = null;

  constructor(
    private readonly ledger: LedgerService,
    private readonly payouts: PayoutsService,
    private readonly withdrawals: WithdrawalsService,
    private readonly reconciliation: ReconciliationService,
  ) {}

  async onModuleInit(): Promise<void> {
    if (process.env.LEDGER_JOBS_DISABLED === 'true') return;
    try {
      this.connection = new Redis(env.REDIS_URL, {
        maxRetriesPerRequest: null,
        lazyConnect: true,
        connectTimeout: 2000,
      });
      await this.connection.connect();
      this.queue = new Queue(LEDGER_QUEUE, { connection: this.connection });
      await this.queue.upsertJobScheduler('net-zero', { pattern: '0 2 * * *', tz: 'Africa/Lagos' });
      await this.queue.upsertJobScheduler('payout-due', { every: 5 * 60_000 });
      await this.queue.upsertJobScheduler('withdrawals-dispatch', { every: 60_000 });
      // Sprint 22: settle withdrawals stuck in processing; daily reconciliation.
      await this.queue.upsertJobScheduler('withdrawals-status', { every: 10 * 60_000 });
      await this.queue.upsertJobScheduler('reconcile', {
        pattern: '30 2 * * *',
        tz: 'Africa/Lagos',
      });
      this.worker = new Worker(
        LEDGER_QUEUE,
        async (job) => {
          if (job.name === 'net-zero') return this.ledger.checkInvariants();
          if (job.name === 'payout-due') return this.payouts.releaseDue();
          if (job.name === 'withdrawals-dispatch') return this.withdrawals.dispatchApproved();
          if (job.name === 'withdrawals-status') return this.withdrawals.reconcileProcessing();
          if (job.name === 'reconcile') return this.reconciliation.reconcile();
          return null;
        },
        { connection: this.connection, concurrency: 1 },
      );
      this.worker.on('failed', (job, err) =>
        this.logger.error(`ledger job ${job?.name} failed: ${err.message}`),
      );
    } catch (error) {
      this.logger.error(
        `Ledger check scheduler unavailable (${(error as Error).message}); nightly check skipped`,
      );
      await this.onModuleDestroy();
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.worker?.close().catch(() => undefined);
    await this.queue?.close().catch(() => undefined);
    this.connection?.disconnect();
    this.worker = null;
    this.queue = null;
    this.connection = null;
  }
}
