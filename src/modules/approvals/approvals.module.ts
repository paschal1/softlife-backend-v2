import { Module } from '@nestjs/common';
import { ApprovalsController } from './approvals.controller';
import { ApprovalsService } from './approvals.service';
import { CartEventsService } from './cart-events.service';

@Module({
  controllers: [ApprovalsController],
  providers: [ApprovalsService, CartEventsService],
  exports: [CartEventsService],
})
export class ApprovalsModule {}
