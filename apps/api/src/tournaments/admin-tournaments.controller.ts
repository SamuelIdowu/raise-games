import { Body, Controller, Get, HttpCode, Param, Post, Query, UseGuards } from '@nestjs/common';
import { z } from 'zod';
import { CurrentUser } from '../auth/current-user.decorator';
import { JwtAuthGuard, type AuthedUser } from '../auth/jwt-auth.guard';
import { StaffMfaGuard } from '../moderation/mfa';
import { ZodValidationPipe } from '../shared/zod-validation.pipe';
import { OrganizersService } from './organizers.service';
import {
  adminTournamentsQuerySchema,
  cancelTournamentSchema,
  organizerQuerySchema,
  reviewSchema,
  tournamentIdParamSchema,
  type AdminTournamentsQuery,
  type CancelTournamentRequest,
  type OrganizerQuery,
  type ReviewRequest,
  type TournamentIdParam,
} from './tournaments.schemas';
import { TournamentsService } from './tournaments.service';

const revokeSchema = z.object({ note: z.string().trim().max(500).optional() });

/** Staff console for Stage 3 (staff role + MFA, like the rest of /admin). */
@Controller('admin')
@UseGuards(JwtAuthGuard, StaffMfaGuard)
export class AdminTournamentsController {
  constructor(
    private readonly tournaments: TournamentsService,
    private readonly organizers: OrganizersService,
  ) {}

  @Get('tournaments')
  list(@Query(new ZodValidationPipe(adminTournamentsQuerySchema)) q: AdminTournamentsQuery) {
    return this.tournaments.adminList(q.status);
  }

  @Post('tournaments/:id/review')
  @HttpCode(200)
  review(
    @CurrentUser() user: AuthedUser,
    @Param(new ZodValidationPipe(tournamentIdParamSchema)) p: TournamentIdParam,
    @Body(new ZodValidationPipe(reviewSchema)) body: ReviewRequest,
  ) {
    return this.tournaments.review(user, p.id, body.approve, body.note);
  }

  @Post('tournaments/:id/cancel')
  @HttpCode(200)
  async cancel(
    @CurrentUser() user: AuthedUser,
    @Param(new ZodValidationPipe(tournamentIdParamSchema)) p: TournamentIdParam,
    @Body(new ZodValidationPipe(cancelTournamentSchema)) body: CancelTournamentRequest,
  ) {
    await this.tournaments.cancel(user, p.id, body.reason);
    return { ok: true };
  }

  @Post('tournaments/:id/clear-attention')
  @HttpCode(200)
  async clearAttention(
    @CurrentUser() user: AuthedUser,
    @Param(new ZodValidationPipe(tournamentIdParamSchema)) p: TournamentIdParam,
  ) {
    await this.tournaments.clearAttention(user, p.id);
    return { ok: true };
  }

  @Get('organizers')
  organizerList(@Query(new ZodValidationPipe(organizerQuerySchema)) q: OrganizerQuery) {
    return this.organizers.list(q.status);
  }

  @Post('organizers/:id/review')
  @HttpCode(200)
  reviewOrganizer(
    @CurrentUser() user: AuthedUser,
    @Param(new ZodValidationPipe(tournamentIdParamSchema)) p: TournamentIdParam,
    @Body(new ZodValidationPipe(reviewSchema)) body: ReviewRequest,
  ) {
    return this.organizers.review(user, p.id, body.approve ? 'approve' : 'reject', body.note);
  }

  @Post('organizers/:id/revoke')
  @HttpCode(200)
  revokeOrganizer(
    @CurrentUser() user: AuthedUser,
    @Param(new ZodValidationPipe(tournamentIdParamSchema)) p: TournamentIdParam,
    @Body(new ZodValidationPipe(revokeSchema)) body: z.infer<typeof revokeSchema>,
  ) {
    return this.organizers.review(user, p.id, 'revoke', body.note);
  }
}
