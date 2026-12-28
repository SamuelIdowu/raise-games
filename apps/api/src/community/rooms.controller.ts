import {
  Body,
  CanActivate,
  Controller,
  Get,
  HttpCode,
  Injectable,
  NotFoundException,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { z } from 'zod';
import { CurrentUser } from '../auth/current-user.decorator';
import { JwtAuthGuard, type AuthedRequest, type AuthedUser } from '../auth/jwt-auth.guard';
import {
  listMessagesQuerySchema,
  reportMessageSchema,
  sendMessageSchema,
  type ListMessagesQuery,
  type ReportMessageRequest,
  type SendMessageRequest,
} from '../chat/chat.schemas';
import { PlayConsentGuard } from '../consent/play-consent.guard';
import { StaffMfaGuard } from '../moderation/mfa';
import { enforceRateLimit } from '../shared/rate-limit';
import { stageFlagEnabled } from '../shared/stage-flag';
import { ZodValidationPipe } from '../shared/zod-validation.pipe';
import { ROOMS_FLAG_KEY } from './rooms.rules';
import { RoomsService } from './rooms.service';

const idParam = z.object({ id: z.uuid() });
type IdParam = z.infer<typeof idParam>;
const messageParam = z.object({ id: z.uuid(), messageId: z.uuid() });
type MessageParam = z.infer<typeof messageParam>;
const silenceBody = z.object({
  userId: z.uuid(),
  minutes: z
    .number()
    .int()
    .min(0)
    .max(30 * 24 * 60),
});
const closedBody = z.object({ closed: z.boolean() });

/** Off means 404: the feature does not exist, like `messaging.dm`. */
@Injectable()
export class RoomsEnabledGuard implements CanActivate {
  async canActivate(): Promise<boolean> {
    if (!(await stageFlagEnabled(ROOMS_FLAG_KEY))) throw new NotFoundException();
    return true;
  }
}

@Controller('rooms')
@UseGuards(JwtAuthGuard, RoomsEnabledGuard)
export class RoomsController {
  constructor(private readonly rooms: RoomsService) {}

  @Get()
  async list(@CurrentUser() user: AuthedUser) {
    await enforceRateLimit(`rl:room:list:${user.sub}`, 120, 60_000);
    return this.rooms.list(user);
  }

  @Get(':id')
  async get(@CurrentUser() user: AuthedUser, @Param(new ZodValidationPipe(idParam)) p: IdParam) {
    await enforceRateLimit(`rl:room:get:${user.sub}`, 120, 60_000);
    return this.rooms.get(user, p.id);
  }

  @Get(':id/messages')
  async messages(
    @CurrentUser() user: AuthedUser,
    @Param(new ZodValidationPipe(idParam)) p: IdParam,
    @Query(new ZodValidationPipe(listMessagesQuerySchema)) q: ListMessagesQuery,
  ) {
    await enforceRateLimit(`rl:chat:list:${user.sub}`, 90, 60_000);
    return this.rooms.messages(user, p.id, q);
  }

  @Post(':id/messages')
  @UseGuards(PlayConsentGuard)
  send(
    @CurrentUser() user: AuthedUser,
    @Param(new ZodValidationPipe(idParam)) p: IdParam,
    @Body(new ZodValidationPipe(sendMessageSchema)) b: SendMessageRequest,
  ) {
    return this.rooms.send(user, p.id, b);
  }

  @Post(':id/read')
  @HttpCode(204)
  async read(@CurrentUser() user: AuthedUser, @Param(new ZodValidationPipe(idParam)) p: IdParam) {
    await enforceRateLimit(`rl:room:read:${user.sub}`, 120, 60_000);
    await this.rooms.markRead(user, p.id);
  }

  @Post(':id/messages/:messageId/report')
  async report(
    @CurrentUser() user: AuthedUser,
    @Param(new ZodValidationPipe(messageParam)) p: MessageParam,
    @Body(new ZodValidationPipe(reportMessageSchema)) b: ReportMessageRequest,
    @Req() req: AuthedRequest,
  ) {
    await enforceRateLimit(`rl:chat:report:${user.sub}`, 20, 3_600_000);
    return this.rooms.report(user, p.id, p.messageId, b, req.ip);
  }
}

/** Room moderation: staff role + MFA, like the rest of /admin. */
@Controller('admin/rooms')
@UseGuards(JwtAuthGuard, StaffMfaGuard, RoomsEnabledGuard)
export class AdminRoomsController {
  constructor(private readonly rooms: RoomsService) {}

  @Post(':id/messages/:messageId/remove')
  @HttpCode(200)
  remove(
    @CurrentUser() user: AuthedUser,
    @Param(new ZodValidationPipe(messageParam)) p: MessageParam,
    @Req() req: AuthedRequest,
  ) {
    return this.rooms.removeMessage(user, p.id, p.messageId, req.ip);
  }

  @Post(':id/silence')
  @HttpCode(200)
  silence(
    @CurrentUser() user: AuthedUser,
    @Param(new ZodValidationPipe(idParam)) p: IdParam,
    @Body(new ZodValidationPipe(silenceBody)) b: z.infer<typeof silenceBody>,
    @Req() req: AuthedRequest,
  ) {
    return this.rooms.silence(user, p.id, b, req.ip);
  }

  @Post(':id/closed')
  @HttpCode(200)
  setClosed(
    @CurrentUser() user: AuthedUser,
    @Param(new ZodValidationPipe(idParam)) p: IdParam,
    @Body(new ZodValidationPipe(closedBody)) b: z.infer<typeof closedBody>,
    @Req() req: AuthedRequest,
  ) {
    return this.rooms.setClosed(user, p.id, b.closed, req.ip);
  }
}
