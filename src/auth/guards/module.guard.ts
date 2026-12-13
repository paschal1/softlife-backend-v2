import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { ModuleKey } from '../../common/modules';
import { OrgPolicies } from '../../modules/settings/org-policies.service';
import type { AuthenticatedRequest } from '../auth.types';
import { REQUIRES_MODULE_KEY } from '../decorators/requires-module.decorator';

const LABELS: Record<ModuleKey, string> = {
  inventory: 'Inventory',
  customers: 'Customers & wallets',
  credit: 'Credit & debt',
  deliveries: 'Deliveries',
  insights: 'Insights',
  orders: 'Custom orders',
};

@Injectable()
export class ModuleGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly policies: OrgPolicies,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const module = this.reflector.getAllAndOverride<ModuleKey | undefined>(REQUIRES_MODULE_KEY, [context.getHandler(), context.getClass()]);
    if (!module) return true;
    const auth = context.switchToHttp().getRequest<AuthenticatedRequest>().auth;
    if (!auth) return true; // public routes never carry a module requirement
    const policy = await this.policies.get(auth.organizationId);
    if (!policy.modules.has(module)) {
      throw new ForbiddenException({
        statusCode: 403,
        error: 'MODULE_DISABLED',
        message: `${LABELS[module]} is switched off for this business. The owner can turn it on in Settings > Modules.`,
      });
    }
    return true;
  }
}
