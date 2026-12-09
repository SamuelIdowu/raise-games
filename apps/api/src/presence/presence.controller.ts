import { Body, Controller, Get, Module, Put, Query, UseGuards } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { AuthModule } from '../auth/auth.module';
import { JwtAuthGuard, type AuthedUser } from '../auth/jwt-auth.guard';
import { CurrentUser } from '../auth/current-user.decorator';
import { ZodValidationPipe } from '../shared/zod-validation.pipe';
import { enforceRateLimit } from '../shared/rate-limit';
import { db, schema } from '../db/client';
import { presenceFor, type Presence } from './presence';

const presenceQuerySchema = z.object({
  ids: z
    .string()
    .transform((s) => s.split(',').filter(Boolean))
    .pipe(z.array(z.uuid()).min(1).max(50)),
});

const settingsSchema = z.object({ showActivity: z.boolean() });

@Controller('presence')
@UseGuards(JwtAuthGuard)
export class PresenceController {
  /** Presence for up to 50 players the viewer has on screen (re-polled about once a minute). */
  @Get()
  async get(
    @CurrentUser() user: AuthedUser,
    @Query(new ZodValidationPipe(presenceQuerySchema)) query: z.infer<typeof presenceQuerySchema>,
  ): Promise<{ items: Record<string, Presence | null> }> {
    await enforceRateLimit(`rl:presence:${user.sub}`, 30, 60_000);
    return { items: Object.fromEntries(await presenceFor(user.sub, query.ids)) };
  }

  @Get('settings')
  async settings(@CurrentUser() user: AuthedUser): Promise<{ showActivity: boolean }> {
    const [row] = await db
      .select({ showActivity: schema.users.showActivity })
      .from(schema.users)
      .where(eq(schema.users.id, user.sub));
    return { showActivity: row?.showActivity ?? true };
  }

  @Put('settings')
  async update(
    @CurrentUser() user: AuthedUser,
    @Body(new ZodValidationPipe(settingsSchema)) body: z.infer<typeof settingsSchema>,
  ): Promise<{ showActivity: boolean }> {
    await db
      .update(schema.users)
      .set({ showActivity: body.showActivity, updatedAt: new Date() })
      .where(eq(schema.users.id, user.sub));
    return { showActivity: body.showActivity };
  }
}

@Module({ imports: [AuthModule], controllers: [PresenceController] })
export class PresenceModule {}
