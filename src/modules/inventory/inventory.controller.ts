import { RequiresModule } from '../../auth/decorators/requires-module.decorator';
import { Body, Controller, Get, Header, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { SetBatchDetailsDto } from '../stock-control/dto/stock-control.dto';
import { ApiBearerAuth, ApiCreatedResponse, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { AuthContext } from '../../auth/auth.types';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import {
  AdjustStockDto,
  ChangeConditionDto,
  ReceiveStockDto,
  StockLevelDto,
  StockLevelsQueryDto,
  StockMovementPageDto,
  StockMovementsQueryDto,
  StockOperationResultDto,
  TransferStockDto,
} from './dto/inventory.dto';
import { InventoryService } from './inventory.service';
import { InventoryViewsService } from './inventory-views.service';
import { InventoryExportService } from './inventory-export.service';
import { InventoryImportService, ITEMS_TEMPLATE, OPENING_STOCK_TEMPLATE } from './inventory-import.service';
import { ImportFileDto, ImportOpeningStockDto, ImportResultDto } from './dto/inventory-import.dto';
import { RequirePermission } from '../../auth/decorators/require-permission.decorator';
import { BatchDto, BatchesQueryDto, InventoryDashboardDto, InventoryDashboardQueryDto } from './dto/inventory-views.dto';

@ApiTags('Inventory')
@ApiBearerAuth()
@RequiresModule('inventory')
@Controller('inventory')
export class InventoryController {
  constructor(
    private readonly inventory: InventoryService,
    private readonly views: InventoryViewsService,
    private readonly imports: InventoryImportService,
    private readonly exports: InventoryExportService,
  ) {}

  @Get('levels')
  @ApiOperation({
    summary: 'Stock on hand',
    description: 'Per branch with locationId, or totals across all branches without it. Includes tracked products with zero stock.',
  })
  @ApiOkResponse({ type: [StockLevelDto] })
  levels(@Query() query: StockLevelsQueryDto): Promise<StockLevelDto[]> {
    return this.inventory.levels(query);
  }

  @Get('movements')
  @RequirePermission('stock.view_history')
  @ApiOperation({ summary: 'Stock history', description: 'Every change to stock, newest first: who, what, why, and which sale or delivery caused it.' })
  @ApiOkResponse({ type: StockMovementPageDto })
  movements(@Query() query: StockMovementsQueryDto): Promise<StockMovementPageDto> {
    return this.inventory.movements(query);
  }

  @Post('receipts')
  @ApiOperation({ summary: 'Receive stock at a branch', description: 'Supplier delivery or a production run. Retry-safe with id.' })
  @ApiCreatedResponse({ type: StockOperationResultDto })
  receive(@CurrentUser() auth: AuthContext, @Body() dto: ReceiveStockDto): Promise<StockOperationResultDto> {
    return this.inventory.receive(auth, dto);
  }

  @Post('adjustments')
  @ApiOperation({ summary: 'Wastage, correction or stock count', description: 'A reason is always required. Cannot take stock below zero.' })
  @ApiCreatedResponse({ type: StockOperationResultDto })
  adjust(@CurrentUser() auth: AuthContext, @Body() dto: AdjustStockDto): Promise<StockOperationResultDto> {
    return this.inventory.adjust(auth, dto);
  }

  @Post('transfers')
  @ApiOperation({ summary: 'Move stock between branches', description: 'Both sides are recorded atomically. Blocked if the sending branch lacks the stock.' })
  @ApiCreatedResponse({ type: StockOperationResultDto })
  transfer(@CurrentUser() auth: AuthContext, @Body() dto: TransferStockDto): Promise<StockOperationResultDto> {
    return this.inventory.transfer(auth, dto);
  }

  @Post('condition-changes')
  @ApiOperation({
    summary: 'Move part of a batch between Available, Damaged and Quarantine',
    description: 'e.g. 5 crushed packs to Damaged, or a suspect batch to Quarantine. Write off damaged stock with an adjustment (kind wastage, condition damaged).',
  })
  @ApiCreatedResponse({ type: StockOperationResultDto })
  changeCondition(@CurrentUser() auth: AuthContext, @Body() dto: ChangeConditionDto): Promise<StockOperationResultDto> {
    return this.inventory.changeCondition(auth, dto);
  }

  @Get('dashboard')
  @ApiOperation({ summary: 'Inventory dashboard cards', description: 'Stock value, low, out of stock, expiring soon, expired, damaged or quarantined.' })
  @ApiOkResponse({ type: InventoryDashboardDto })
  dashboard(@CurrentUser() auth: AuthContext, @Query() q: InventoryDashboardQueryDto): Promise<InventoryDashboardDto> {
    return this.views.dashboard(auth, q.locationId);
  }

  @Post('batches/:id/details')
  @RequirePermission('stock.adjust')
  @ApiOperation({
    summary: 'Give starting stock its batch details',
    description: 'Stock that existed before batches were tracked has no batch number or expiry. Split it into the real batches on the shelf; available stock is unchanged.',
  })
  @ApiCreatedResponse({ type: StockOperationResultDto })
  setBatchDetails(@CurrentUser() auth: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Body() dto: SetBatchDetailsDto): Promise<StockOperationResultDto> {
    return this.inventory.setBatchDetails(auth, id, dto);
  }

  @Get('batches')
  @ApiOperation({ summary: 'Batches', description: 'Every batch with stock: expiry, condition quantities and cost. Filter by status: available, expiring, expired, damaged, quarantine.' })
  @ApiOkResponse({ type: [BatchDto] })
  batches(@CurrentUser() auth: AuthContext, @Query() q: BatchesQueryDto): Promise<BatchDto[]> {
    return this.views.batches(auth, q);
  }

  // ─── Bulk import ───────────────────────────────────────────────────────────────

  @Get('imports/items/template.csv')
  @Header('Content-Type', 'text/csv; charset=utf-8')
  @Header('Content-Disposition', 'attachment; filename="softlife-items-template.csv"')
  @ApiOperation({ summary: 'Items import template', description: 'Columns with example rows. Open in Excel, fill in, Save As CSV UTF-8.' })
  itemsTemplate(): string {
    return '\uFEFF' + ITEMS_TEMPLATE;
  }

  @Get('imports/opening-stock/template.csv')
  @Header('Content-Type', 'text/csv; charset=utf-8')
  @Header('Content-Disposition', 'attachment; filename="softlife-opening-stock-template.csv"')
  @ApiOperation({ summary: 'Opening stock import template' })
  openingStockTemplate(): string {
    return '\uFEFF' + OPENING_STOCK_TEMPLATE;
  }

  @Post('imports/items')
  @RequirePermission('products.manage')
  @ApiOperation({
    summary: 'Import items',
    description:
      'Send with dryRun: true first to check every row (ok / warning / error, in plain words), then dryRun: false to apply. ' +
      'All or nothing: nothing is saved while any row has an error. Matches existing items by SKU, then barcode, then name, so re-importing updates.',
  })
  @ApiCreatedResponse({ type: ImportResultDto })
  importItems(@CurrentUser() auth: AuthContext, @Body() dto: ImportFileDto): Promise<ImportResultDto> {
    return this.imports.importItems(auth, dto);
  }

  @Post('imports/opening-stock')
  @RequirePermission('stock.receive')
  @ApiOperation({
    summary: 'Import opening stock',
    description: 'Quantities per item and branch, in base units or a pack size, with batch number and expiry. Preview with dryRun: true, then confirm. Retry-safe with id.',
  })
  @ApiCreatedResponse({ type: ImportResultDto })
  importOpeningStock(@CurrentUser() auth: AuthContext, @Body() dto: ImportOpeningStockDto): Promise<ImportResultDto> {
    return this.imports.importOpeningStock(auth, dto);
  }

  // ─── Exports ───────────────────────────────────────────────────────────────────

  @Get('exports/items.csv')
  @Header('Content-Type', 'text/csv; charset=utf-8')
  @Header('Content-Disposition', 'attachment; filename="items.csv"')
  @ApiOperation({ summary: 'Export items', description: 'Re-importable. Costs included only for roles that may see them.' })
  exportItems(@CurrentUser() auth: AuthContext): Promise<string> {
    return this.exports.items(auth);
  }

  @Get('exports/stock.csv')
  @Header('Content-Type', 'text/csv; charset=utf-8')
  @Header('Content-Disposition', 'attachment; filename="stock.csv"')
  @ApiOperation({ summary: 'Export stock levels', description: 'Available, damaged and quarantined per item per branch, with value for cost-permitted roles.' })
  exportStock(@CurrentUser() auth: AuthContext, @Query() q: InventoryDashboardQueryDto): Promise<string> {
    return this.exports.stock(auth, q.locationId);
  }

  @Get('exports/batches.csv')
  @Header('Content-Type', 'text/csv; charset=utf-8')
  @Header('Content-Disposition', 'attachment; filename="batches.csv"')
  @ApiOperation({ summary: 'Export batches', description: 'Every batch with stock, expiry and condition.' })
  exportBatches(@CurrentUser() auth: AuthContext, @Query() q: InventoryDashboardQueryDto): Promise<string> {
    return this.exports.batches(auth, q.locationId);
  }
}
