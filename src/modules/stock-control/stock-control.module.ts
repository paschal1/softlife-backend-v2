import { Module } from '@nestjs/common';
import { InventoryModule } from '../inventory/inventory.module';
import { ProcurementModule } from '../procurement/procurement.module';
import { ApprovalQueueService } from './approval-queue.service';
import { ApprovalQueueController, StockCountsController, TransfersController } from './stock-control.controller';
import { StockCountsService } from './stock-counts.service';
import { TransfersService } from './transfers.service';

@Module({
  imports: [InventoryModule, ProcurementModule],
  controllers: [StockCountsController, TransfersController, ApprovalQueueController],
  providers: [StockCountsService, TransfersService, ApprovalQueueService],
})
export class StockControlModule {}
