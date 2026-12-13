import { Global, Module } from '@nestjs/common';
import { ApprovalPolicy } from './approval-policy.service';
import { DocumentApproval } from './document-approval.service';

/** Approval rules are enforced by sales, tills and stock alike. */
@Global()
@Module({
  providers: [ApprovalPolicy, DocumentApproval],
  exports: [ApprovalPolicy, DocumentApproval],
})
export class ApprovalsCoreModule {}
