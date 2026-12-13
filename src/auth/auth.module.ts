import { Global, Module } from '@nestjs/common';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { ManagerApproval } from './manager-approval.service';
import { PasswordHasher } from './password-hasher.service';
import { PermissionsCache } from './permissions-cache.service';
import { PinVerifier } from './pin-verifier.service';
import { SessionService } from './session.service';

/** Global: permission lookups, PIN checks and manager approvals are used across the app. */
@Global()
@Module({
  controllers: [AuthController],
  providers: [AuthService, SessionService, PasswordHasher, PinVerifier, ManagerApproval, PermissionsCache],
  exports: [PasswordHasher, PinVerifier, ManagerApproval, PermissionsCache],
})
export class AuthModule {}
