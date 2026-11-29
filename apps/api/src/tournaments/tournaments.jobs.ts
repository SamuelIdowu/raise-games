import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Queue, Worker } from 'bullmq';
import Redis from 'ioredis';
import { env } from '../config/env.instance';
import { TournamentMoneyService } from './tournament-money.service';
import { TournamentsService } from './tournaments.service';

export const TOURNAMENTS_QUEUE = 'tournaments';

/**
 * Stage 3 timers, on keyed BullMQ schedulers (one run per tick across API instances):
 * - `schedule` (every minute): open check-in, start events whose start time has come;
 * - `deadlines` (every minute): matches with no result by their deadline are a double
 *   forfeit, so the bracket keeps moving;
 * - `settle` (every 5 minutes): pay prize pools of finished events with no live disputes;
 * - `prizes` (every 5 minutes): move prizes past their dispute window to available.
 *
 * A database sweep on the same interval runs if Redis is unavailable, so timers still fire
 * after a Redis restart (Stage 1 acceptance criterion for timers).
 * TOURNAMENT_JOBS_DISABLED=true turns both off (tests call the services directly).
 */
@Injectable()
export class TournamentJobs implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(TournamentJobs.name);
  private queue: Queue | null = null;
  private worker: Worker | null = null;
  private connection: Redis | null = null;
  private sweep: NodeJS.Timeout | null = null;

  constructor(
    private readonly tournaments: TournamentsService,
    private readonly money: TournamentMoneyService,
  ) {}

  async run(name: string): Promise<number> {
    if (name === 'schedule') return this.tournaments.runSchedule();
    if (name === 'deadlines') return this.tournaments.expireDueMatches();
    if (name === 'settle') return this.tournaments.settleDue();
    if (name === 'prizes') return this.money.releaseDuePrizes();
    return 0;
  }

  async onModuleInit(): Promise<void> {
    if (process.env.TOURNAMENT_JOBS_DISABLED === 'true') return;
    try {
      this.connection = new Redis(env.REDIS_URL, {
        maxRetriesPerRequest: null,
        lazyConnect: true,
        connectTimeout: 2000,
      });
      await this.connection.connect();
      this.queue = new Queue(TOURNAMENTS_QUEUE, { connection: this.connection });
      await this.queue.upsertJobScheduler('schedule', { every: 60_000 });
      await this.queue.upsertJobScheduler('deadlines', { every: 60_000 });
      await this.queue.upsertJobScheduler('settle', { every: 5 * 60_000 });
      await this.queue.upsertJobScheduler('prizes', { every: 5 * 60_000 });
      this.worker = new Worker(TOURNAMENTS_QUEUE, (job) => this.run(job.name), {
        connection: this.connection,
        concurrency: 1,
      });
      this.worker.on('failed', (job, err) =>
        this.logger.error(`tournament job ${job?.name} failed: ${err.message}`),
      );
    } catch (error) {
      this.logger.error(
        `Tournament scheduler unavailable (${(error as Error).message}); using the database sweep`,
      );
      await this.closeQueue();
      this.sweep = setInterval(() => {
        void (async () => {
          for (const name of ['schedule', 'deadlines', 'settle', 'prizes']) {
            await this.run(name).catch((e: Error) =>
              this.logger.error(`tournament sweep ${name} failed: ${e.message}`),
            );
          }
        })();
      }, 60_000);
      this.sweep.unref?.();
    }
  }

  private async closeQueue(): Promise<void> {
    await this.worker?.close().catch(() => undefined);
    await this.queue?.close().catch(() => undefined);
    this.connection?.disconnect();
    this.worker = null;
    this.queue = null;
    this.connection = null;
  }

  async onModuleDestroy(): Promise<void> {
    if (this.sweep) clearInterval(this.sweep);
    await this.closeQueue();
  }
}
