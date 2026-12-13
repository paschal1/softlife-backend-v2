import { Module } from '@nestjs/common';
import { InventoryModule } from '../inventory/inventory.module';
import { SuppliersModule } from '../suppliers/suppliers.module';
import { GoodsReceiptsService } from './goods-receipts.service';
import { GoodsReceiptsController, PurchaseOrdersController } from './procurement.controller';
import { PurchaseOrdersService } from './purchase-orders.service';

@Module({
  imports: [InventoryModule, SuppliersModule],
  controllers: [PurchaseOrdersController, GoodsReceiptsController],
  providers: [PurchaseOrdersService, GoodsReceiptsService],
  exports: [PurchaseOrdersService, GoodsReceiptsService],
})
export class ProcurementModule {}
