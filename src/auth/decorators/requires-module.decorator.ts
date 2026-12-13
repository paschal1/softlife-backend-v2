import { SetMetadata } from '@nestjs/common';
import type { ModuleKey } from '../../common/modules';

export const REQUIRES_MODULE_KEY = 'requiresModule';

/** The endpoint belongs to a switchable module: refused while the business has it off. */
export const RequiresModule = (module: ModuleKey) => SetMetadata(REQUIRES_MODULE_KEY, module);
