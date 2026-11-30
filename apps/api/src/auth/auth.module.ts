import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { env } from '../config/env.instance';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { AccountService } from './account.service';
import { SmsService } from './sms.service';
import { JwtAuthGuard } from './jwt-auth.guard';
import { RolesGuard } from './roles.guard';
import { parseTtl } from './auth.utils';
import { ClerkAuthService } from './clerk-auth.service';
import { CLERK_GATEWAY, ClerkBackendGateway } from './clerk.gateway';

@Module({
  imports: [
    JwtModule.register({
      secret: env.JWT_ACCESS_SECRET,
      signOptions: { expiresIn: parseTtl(env.JWT_ACCESS_TTL) / 1000 },
    }),
  ],
  controllers: [AuthController],
  providers: [
    AuthService,
    AccountService,
    ClerkAuthService,
    { provide: CLERK_GATEWAY, useClass: ClerkBackendGateway },
    SmsService,
    JwtAuthGuard,
    RolesGuard,
  ],
  exports: [AuthService, JwtAuthGuard, RolesGuard, JwtModule],
})
export class AuthModule {}
