import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PERMISSIONS, type Permission } from '../../common/permissions';
import type { AuthenticatedRequest } from '../auth.types';
import { IS_PUBLIC_KEY } from '../decorators/public.decorator';
import { REQUIRE_PERMISSION_KEY } from '../decorators/require-permission.decorator';

@Injectable()
export class PermissionsGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const targets = [context.getHandler(), context.getClass()];
    if (this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, targets)) return true;
    const required = this.reflector.getAllAndOverride<Permission[] | undefined>(REQUIRE_PERMISSION_KEY, targets);
    if (!required || required.length === 0) return true;

    const auth = context.switchToHttp().getRequest<AuthenticatedRequest>().auth;
    if (auth && required.some((p) => auth.permissions.has(p))) return true;
    throw new ForbiddenException({
      statusCode: 403,
      error: 'PERMISSION_REQUIRED',
      message: `Your role doesn't allow this: ${PERMISSIONS[required[0]!].label.toLowerCase()}.`,
      permission: required[0],
    });
  }
}
