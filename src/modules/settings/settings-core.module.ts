import { Global, Module } from '@nestjs/common';
import { OrgPolicies } from './org-policies.service';

/** OrgPolicies is needed everywhere settings are enforced (sales, wallets, customers, guards). */
@Global()
@Module({
  providers: [OrgPolicies],
  exports: [OrgPolicies],
})
export class SettingsCoreModule {}
