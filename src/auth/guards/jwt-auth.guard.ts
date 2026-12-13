import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import type { AccessTokenClaims, AuthenticatedRequest } from '../auth.types';
import { PermissionsCache } from '../permissions-cache.service';
import { IS_PUBLIC_KEY } from '../decorators/public.decorator';

@Injectable()
export class JwtAuthGuard implements CanActivate {
  constructor(
    private readonly jwt: JwtService,
    private readonly reflector: Reflector,
    private readonly access: PermissionsCache,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) return true;

    const req = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const header = req.headers.authorization;
    if (!header?.startsWith('Bearer ')) throw new UnauthorizedException('Missing access token');

    let claims: AccessTokenClaims;
    try {
      claims = await this.jwt.verifyAsync<AccessTokenClaims>(header.slice('Bearer '.length));
    } catch {
      throw new UnauthorizedException('Invalid or expired access token');
    }
    // Current role and permissions, not the ones in the token.
    const access = await this.access.forUser(claims.org, claims.sub);
    if (!access?.isActive) throw new UnauthorizedException('This account has been deactivated');
    req.auth = {
      userId: claims.sub,
      organizationId: claims.org,
      role: access.kind,
      roleId: access.roleId,
      permissions: access.permissions,
      locationId: claims.loc ?? null,
      sessionId: claims.sid,
    };
    return true;
  }
}
