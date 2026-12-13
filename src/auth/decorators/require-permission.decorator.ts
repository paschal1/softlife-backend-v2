import { SetMetadata } from '@nestjs/common';
import type { Permission } from '../../common/permissions';

export const REQUIRE_PERMISSION_KEY = 'requirePermission';

/** The caller's role must include at least one of these permissions. */
export const RequirePermission = (...permissions: Permission[]) => SetMetadata(REQUIRE_PERMISSION_KEY, permissions);
