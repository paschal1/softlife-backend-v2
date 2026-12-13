import { Module } from '@nestjs/common';
import { InventoryController } from './inventory.controller';
import { InventoryService } from './inventory.service';
import { InventoryViewsService } from './inventory-views.service';
import { InventoryImportService } from './inventory-import.service';
import { InventoryExportService } from './inventory-export.service';
import { StockLedger } from './stock-ledger.service';

@Module({
  controllers: [InventoryController],
  providers: [InventoryService, InventoryViewsService, InventoryImportService, InventoryExportService, StockLedger],
  // Products (opening stock) and Sales (decrement on sale) record through the same ledger.
  exports: [StockLedger],
})
export class InventoryModule {}
