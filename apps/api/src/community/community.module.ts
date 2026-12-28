import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { RealtimeCoreModule } from '../realtime/realtime-core.module';
import { AdminRoomsController, RoomsController, RoomsEnabledGuard } from './rooms.controller';
import { RoomsService } from './rooms.service';

/** One moderated chat room per game. Behind the `community.rooms` flag, off by default. */
@Module({
  imports: [AuthModule, RealtimeCoreModule],
  controllers: [RoomsController, AdminRoomsController],
  providers: [RoomsService, RoomsEnabledGuard],
  exports: [RoomsService],
})
export class CommunityModule {}
