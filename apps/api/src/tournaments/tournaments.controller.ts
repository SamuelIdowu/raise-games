import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { CurrentUser } from '../auth/current-user.decorator';
import { JwtAuthGuard, type AuthedUser } from '../auth/jwt-auth.guard';
import { PlayConsentGuard } from '../consent/play-consent.guard';
import { enforceRateLimit } from '../shared/rate-limit';
import { ZodValidationPipe } from '../shared/zod-validation.pipe';
import { OrganizersService } from './organizers.service';
import {
  applyOrganizerSchema,
  cancelTournamentSchema,
  createTournamentSchema,
  disqualifySchema,
  listTournamentsQuerySchema,
  tournamentIdParamSchema,
  updateTournamentSchema,
  type ApplyOrganizerRequest,
  type CancelTournamentRequest,
  type CreateTournamentRequest,
  type DisqualifyRequest,
  type ListTournamentsQuery,
  type TournamentIdParam,
  type UpdateTournamentRequest,
} from './tournaments.schemas';
import { TournamentsService } from './tournaments.service';

/** Stage 3: players browse and join tournaments; organizers create and run them. */
@Controller('tournaments')
@UseGuards(JwtAuthGuard)
export class TournamentsController {
  constructor(private readonly tournaments: TournamentsService) {}

  @Get()
  async list(
    @CurrentUser() user: AuthedUser,
    @Query(new ZodValidationPipe(listTournamentsQuerySchema)) q: ListTournamentsQuery,
  ) {
    await enforceRateLimit(`rl:tournaments:list:${user.sub}`, 120, 60_000);
    return this.tournaments.list(user.sub, q);
  }

  @Get(':id')
  async detail(
    @CurrentUser() user: AuthedUser,
    @Param(new ZodValidationPipe(tournamentIdParamSchema)) p: TournamentIdParam,
  ) {
    await enforceRateLimit(`rl:tournaments:detail:${user.sub}`, 120, 60_000);
    return this.tournaments.get(p.id, user);
  }

  @Post()
  @UseGuards(PlayConsentGuard)
  async create(
    @CurrentUser() user: AuthedUser,
    @Body(new ZodValidationPipe(createTournamentSchema)) body: CreateTournamentRequest,
  ) {
    await enforceRateLimit(`rl:tournaments:create:${user.sub}`, 10, 60_000);
    return this.tournaments.create(user, body);
  }

  @Patch(':id')
  async update(
    @CurrentUser() user: AuthedUser,
    @Param(new ZodValidationPipe(tournamentIdParamSchema)) p: TournamentIdParam,
    @Body(new ZodValidationPipe(updateTournamentSchema)) body: UpdateTournamentRequest,
  ) {
    await this.tournaments.update(user, p.id, body);
    return { ok: true };
  }

  @Post(':id/submit')
  @HttpCode(200)
  submit(
    @CurrentUser() user: AuthedUser,
    @Param(new ZodValidationPipe(tournamentIdParamSchema)) p: TournamentIdParam,
  ) {
    return this.tournaments.submit(user, p.id);
  }

  @Post(':id/register')
  @HttpCode(200)
  @UseGuards(PlayConsentGuard)
  async register(
    @CurrentUser() user: AuthedUser,
    @Param(new ZodValidationPipe(tournamentIdParamSchema)) p: TournamentIdParam,
  ) {
    await enforceRateLimit(`rl:tournaments:register:${user.sub}`, 20, 60_000);
    return this.tournaments.register(user.sub, p.id);
  }

  @Post(':id/withdraw')
  @HttpCode(200)
  async withdraw(
    @CurrentUser() user: AuthedUser,
    @Param(new ZodValidationPipe(tournamentIdParamSchema)) p: TournamentIdParam,
  ) {
    await this.tournaments.withdraw(user.sub, p.id);
    return { ok: true };
  }

  @Post(':id/check-in')
  @HttpCode(200)
  async checkIn(
    @CurrentUser() user: AuthedUser,
    @Param(new ZodValidationPipe(tournamentIdParamSchema)) p: TournamentIdParam,
  ) {
    await this.tournaments.checkIn(user.sub, p.id);
    return { ok: true };
  }

  @Post(':id/start')
  @HttpCode(200)
  async start(
    @CurrentUser() user: AuthedUser,
    @Param(new ZodValidationPipe(tournamentIdParamSchema)) p: TournamentIdParam,
  ) {
    await this.tournaments.startNow(user, p.id);
    return { ok: true };
  }

  @Post(':id/cancel')
  @HttpCode(200)
  async cancel(
    @CurrentUser() user: AuthedUser,
    @Param(new ZodValidationPipe(tournamentIdParamSchema)) p: TournamentIdParam,
    @Body(new ZodValidationPipe(cancelTournamentSchema)) body: CancelTournamentRequest,
  ) {
    await this.tournaments.cancel(user, p.id, body.reason);
    return { ok: true };
  }

  @Post(':id/disqualify')
  @HttpCode(200)
  async disqualify(
    @CurrentUser() user: AuthedUser,
    @Param(new ZodValidationPipe(tournamentIdParamSchema)) p: TournamentIdParam,
    @Body(new ZodValidationPipe(disqualifySchema)) body: DisqualifyRequest,
  ) {
    await this.tournaments.disqualify(user, p.id, body.userId, body.reason);
    return { ok: true };
  }
}

/** A player asks to become a tournament organizer. */
@Controller('organizers')
@UseGuards(JwtAuthGuard)
export class OrganizersController {
  constructor(
    private readonly organizers: OrganizersService,
    private readonly tournaments: TournamentsService,
  ) {}

  @Get('me')
  async me(@CurrentUser() user: AuthedUser) {
    return {
      application: await this.organizers.mine(user.sub),
      canHost: await this.tournaments.canHost(user),
      // Staff-hosted events open without review, whatever they charge.
      skipsReview: TournamentsService.isStaff(user),
    };
  }

  @Post('apply')
  @HttpCode(200)
  async apply(
    @CurrentUser() user: AuthedUser,
    @Body(new ZodValidationPipe(applyOrganizerSchema)) body: ApplyOrganizerRequest,
  ) {
    await enforceRateLimit(`rl:organizers:apply:${user.sub}`, 5, 3_600_000);
    return this.organizers.apply(user.sub, body.pitch);
  }
}
