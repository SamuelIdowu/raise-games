import { Module, OnModuleInit } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { OutboxRelay } from '../realtime/outbox-relay';
import { RealtimeCoreModule } from '../realtime/realtime-core.module';
import { WalletModule } from '../wallet/wallet.module';
import { AdminTournamentsController } from './admin-tournaments.controller';
import { OrganizersService } from './organizers.service';
import { TournamentJobs } from './tournaments.jobs';
import { TournamentMoneyService } from './tournament-money.service';
import { OrganizersController, TournamentsController } from './tournaments.controller';
import { TOURNAMENT_EVENT_TYPES, TournamentsService } from './tournaments.service';

/**
 * Stage 3: tournaments. Bracket matches are ordinary 1v1 matches (with a hidden backing
 * challenge), so results, disputes, ratings, chat and notifications reuse Stages 1–2.
 */
@Module({
  imports: [AuthModule, RealtimeCoreModule, WalletModule],
  controllers: [TournamentsController, OrganizersController, AdminTournamentsController],
  providers: [TournamentsService, TournamentMoneyService, OrganizersService, TournamentJobs],
  exports: [TournamentsService, TournamentMoneyService],
})
export class TournamentsModule implements OnModuleInit {
  constructor(
    private readonly relay: OutboxRelay,
    private readonly tournaments: TournamentsService,
  ) {}

  /** The bracket is an outbox consumer with its own delivery state. */
  onModuleInit(): void {
    this.relay.register({
      name: 'tournaments',
      matches: (type) => (TOURNAMENT_EVENT_TYPES as readonly string[]).includes(type),
      handle: (event) => this.tournaments.handle(event),
    });
  }
}
