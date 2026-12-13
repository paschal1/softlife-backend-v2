import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiCreatedResponse, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { AuthContext } from '../../auth/auth.types';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../auth/decorators/require-permission.decorator';
import { RequiresModule } from '../../auth/decorators/requires-module.decorator';
import {
  CreateGoodsReceiptDto,
  CreatePurchaseOrderDto,
  GoodsReceiptDto,
  GoodsReceiptQueryDto,
  PurchaseOrderDto,
  PurchaseOrderQueryDto,
  SubmitDto,
  SuggestedLineDto,
  SuggestionQueryDto,
  UpdatePurchaseOrderDto,
} from './dto/procurement.dto';
import { GoodsReceiptsService } from './goods-receipts.service';
import { PurchaseOrdersService } from './purchase-orders.service';

@ApiTags('Purchase orders')
@ApiBearerAuth()
@RequiresModule('inventory')
@Controller('purchase-orders')
export class PurchaseOrdersController {
  constructor(private readonly orders: PurchaseOrdersService) {}

  @Get()
  @RequirePermission('suppliers.manage', 'stock.receive')
  @ApiOperation({ summary: 'Purchase orders', description: 'Newest first; filter by status or supplier.' })
  @ApiOkResponse({ type: [PurchaseOrderDto] })
  list(@Query() q: PurchaseOrderQueryDto): Promise<PurchaseOrderDto[]> {
    return this.orders.list(q);
  }

  @Get('suggestions')
  @RequirePermission('suppliers.manage')
  @ApiOperation({ summary: 'Create from low stock', description: 'Items at or below reorder level at a branch, with quantities in the purchase unit and last prices.' })
  @ApiOkResponse({ type: [SuggestedLineDto] })
  suggestions(@Query() q: SuggestionQueryDto): Promise<SuggestedLineDto[]> {
    return this.orders.suggestions(q);
  }

  @Get(':id')
  @RequirePermission('suppliers.manage', 'stock.receive')
  @ApiOkResponse({ type: PurchaseOrderDto })
  get(@Param('id', ParseUUIDPipe) id: string): Promise<PurchaseOrderDto> {
    return this.orders.get(id);
  }

  @Post()
  @RequirePermission('suppliers.manage')
  @ApiOperation({ summary: 'Create a purchase order', description: 'A draft, or submitted straight away with submit: true. Retry-safe with id.' })
  @ApiCreatedResponse({ type: PurchaseOrderDto })
  create(@CurrentUser() auth: AuthContext, @Body() dto: CreatePurchaseOrderDto): Promise<PurchaseOrderDto> {
    return this.orders.create(auth, dto);
  }

  @Patch(':id')
  @RequirePermission('suppliers.manage')
  @ApiOperation({ summary: 'Edit a draft or rejected order' })
  @ApiOkResponse({ type: PurchaseOrderDto })
  update(@CurrentUser() auth: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdatePurchaseOrderDto): Promise<PurchaseOrderDto> {
    return this.orders.update(auth, id, dto);
  }

  @Post(':id/submit')
  @RequirePermission('suppliers.manage')
  @ApiOperation({ summary: 'Submit for approval', description: 'Approved at once when the rules allow or a manager enters their PIN; otherwise it waits in the approval queue.' })
  @ApiOkResponse({ type: PurchaseOrderDto })
  submit(@CurrentUser() auth: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Body() dto: SubmitDto): Promise<PurchaseOrderDto> {
    return this.orders.submit(auth, id, dto.managerApproval);
  }

  @Post(':id/sent')
  @RequirePermission('suppliers.manage')
  @ApiOperation({ summary: 'Mark as sent to the supplier' })
  @ApiOkResponse({ type: PurchaseOrderDto })
  sent(@CurrentUser() auth: AuthContext, @Param('id', ParseUUIDPipe) id: string): Promise<PurchaseOrderDto> {
    return this.orders.markSent(auth, id);
  }

  @Post(':id/cancel')
  @RequirePermission('suppliers.manage')
  @ApiOperation({ summary: 'Cancel an order nothing has arrived on' })
  @ApiOkResponse({ type: PurchaseOrderDto })
  cancel(@CurrentUser() auth: AuthContext, @Param('id', ParseUUIDPipe) id: string): Promise<PurchaseOrderDto> {
    return this.orders.cancel(auth, id);
  }

  @Post(':id/close-short')
  @RequirePermission('suppliers.manage')
  @ApiOperation({ summary: 'Close a part-delivered order', description: "The rest isn't coming." })
  @ApiOkResponse({ type: PurchaseOrderDto })
  closeShort(@CurrentUser() auth: AuthContext, @Param('id', ParseUUIDPipe) id: string): Promise<PurchaseOrderDto> {
    return this.orders.closeShort(auth, id);
  }
}

@ApiTags('Goods receipts')
@ApiBearerAuth()
@RequiresModule('inventory')
@Controller('goods-receipts')
export class GoodsReceiptsController {
  constructor(private readonly receipts: GoodsReceiptsService) {}

  @Get()
  @RequirePermission('stock.receive', 'suppliers.manage')
  @ApiOkResponse({ type: [GoodsReceiptDto] })
  list(@CurrentUser() auth: AuthContext, @Query() q: GoodsReceiptQueryDto): Promise<GoodsReceiptDto[]> {
    return this.receipts.list(auth, q);
  }

  @Get(':id')
  @RequirePermission('stock.receive', 'suppliers.manage')
  @ApiOperation({ summary: 'A delivery, with any differences from its order' })
  @ApiOkResponse({ type: GoodsReceiptDto })
  get(@CurrentUser() auth: AuthContext, @Param('id', ParseUUIDPipe) id: string): Promise<GoodsReceiptDto> {
    return this.receipts.get(auth, id);
  }

  @Post()
  @ApiOperation({
    summary: 'Record a delivery',
    description:
      'With or without a purchase order. Good units go to Available, damaged ones straight to Damaged, with batch and expiry. ' +
      "Posted at once when the rules allow (or with a manager's PIN), else it waits in the approval queue. Posting raises the supplier's bill. Retry-safe with id.",
  })
  @ApiCreatedResponse({ type: GoodsReceiptDto })
  create(@CurrentUser() auth: AuthContext, @Body() dto: CreateGoodsReceiptDto): Promise<GoodsReceiptDto> {
    return this.receipts.create(auth, dto);
  }
}
