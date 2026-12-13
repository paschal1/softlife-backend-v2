import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post, Put, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiCreatedResponse, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { AuthContext } from '../../auth/auth.types';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../auth/decorators/require-permission.decorator';
import { RequiresModule } from '../../auth/decorators/requires-module.decorator';
import {
  ApproveFileDto, CancelOrderDto, ConfirmOrderDto, CreateOrderDto, DeliverOrderDto, OrderDto, OrderPaymentDto, OrderQueryDto, OrderSettingsDto,
  OrderSummaryDto, RecordMaterialsDto, UpdateOrderDto, UpdateOrderSettingsDto, UpdateStageDto, UploadOrderFileDto,
} from './dto/orders.dto';
import { OrderProductionService } from './order-production.service';
import { OrdersService } from './orders.service';

@ApiTags('Custom orders')
@ApiBearerAuth()
@RequiresModule('orders')
@Controller('orders')
export class OrdersController {
  constructor(
    private readonly orders: OrdersService,
    private readonly production: OrderProductionService,
  ) {}

  @Get('settings')
  @RequirePermission('orders.manage', 'orders.produce')
  @ApiOperation({ summary: 'Order settings', description: 'The deposit percentage and the production stages every new order gets.' })
  @ApiOkResponse({ type: OrderSettingsDto })
  settings(): Promise<OrderSettingsDto> {
    return this.orders.settings();
  }

  @Patch('settings')
  @RequirePermission('settings.manage')
  @ApiOkResponse({ type: OrderSettingsDto })
  updateSettings(@CurrentUser() auth: AuthContext, @Body() dto: UpdateOrderSettingsDto): Promise<OrderSettingsDto> {
    return this.orders.updateSettings(auth, dto);
  }

  @Get()
  @RequirePermission('orders.manage', 'orders.produce')
  @ApiOperation({ summary: 'Orders and quotes', description: 'Jobs under way first, by due date. Filter by status, customer, late, or money owing.' })
  @ApiOkResponse({ type: [OrderSummaryDto] })
  list(@Query() q: OrderQueryDto): Promise<OrderSummaryDto[]> {
    return this.orders.list(q);
  }

  @Get(':id')
  @RequirePermission('orders.manage', 'orders.produce')
  @ApiOperation({ summary: 'An order with its lines, payments, stages, artwork and materials' })
  @ApiOkResponse({ type: OrderDto })
  get(@CurrentUser() auth: AuthContext, @Param('id', ParseUUIDPipe) id: string): Promise<OrderDto> {
    return this.orders.get(auth, id);
  }

  @Post()
  @RequirePermission('orders.manage')
  @ApiOperation({ summary: 'Create a quote', description: 'Lines with sizes/colours and customisation. Tax follows Settings > Taxes; the deposit follows the order settings. Retry-safe with id.' })
  @ApiCreatedResponse({ type: OrderDto })
  create(@CurrentUser() auth: AuthContext, @Body() dto: CreateOrderDto): Promise<OrderDto> {
    return this.orders.create(auth, dto);
  }

  @Patch(':id')
  @RequirePermission('orders.manage')
  @ApiOperation({ summary: 'Change a quote', description: 'Quotes only; once accepted, the agreed work and price are fixed.' })
  @ApiOkResponse({ type: OrderDto })
  update(@CurrentUser() auth: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateOrderDto): Promise<OrderDto> {
    return this.orders.update(auth, id, dto);
  }

  @Post(':id/confirm')
  @RequirePermission('orders.manage')
  @ApiOperation({ summary: 'The customer accepted: start the job', description: '409 DEPOSIT_REQUIRED until the deposit is paid (or waived by someone allowed to). Creates the production stages.' })
  @ApiOkResponse({ type: OrderDto })
  confirm(@CurrentUser() auth: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ConfirmOrderDto): Promise<OrderDto> {
    return this.orders.confirm(auth, id, dto);
  }

  @Post(':id/payments')
  @RequirePermission('orders.manage')
  @ApiOperation({ summary: 'Take a deposit or part-payment', description: 'Allowed from quote to handover, never above the balance. Retry-safe with id.' })
  @ApiCreatedResponse({ type: OrderDto })
  pay(@CurrentUser() auth: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Body() dto: OrderPaymentDto): Promise<OrderDto> {
    return this.orders.pay(auth, id, dto);
  }

  @Post(':id/deliver')
  @RequirePermission('orders.manage')
  @ApiOperation({ summary: 'Hand over (collected or delivered)', description: '409 BALANCE_OWING unless paid in full, or waived by someone allowed to.' })
  @ApiOkResponse({ type: OrderDto })
  deliver(@CurrentUser() auth: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Body() dto: DeliverOrderDto): Promise<OrderDto> {
    return this.orders.deliver(auth, id, dto);
  }

  @Post(':id/cancel')
  @RequirePermission('orders.manage')
  @ApiOperation({ summary: 'Cancel', description: 'If money was paid, say how it is being refunded; the refund is recorded in full.' })
  @ApiOkResponse({ type: OrderDto })
  cancel(@CurrentUser() auth: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Body() dto: CancelOrderDto): Promise<OrderDto> {
    return this.orders.cancel(auth, id, dto);
  }

  // ─── Production ────────────────────────────────────────────────────────────────

  @Patch(':id/stages/:stageId')
  @RequirePermission('orders.produce', 'orders.manage')
  @ApiOperation({ summary: 'Move a stage on, assign it, set its due date', description: 'The order becomes in production when work starts, and ready when every stage is done or skipped.' })
  @ApiOkResponse({ type: OrderDto })
  stage(@CurrentUser() auth: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Param('stageId', ParseUUIDPipe) stageId: string, @Body() dto: UpdateStageDto): Promise<OrderDto> {
    return this.production.updateStage(auth, id, stageId, dto);
  }

  @Put(':id/files')
  @RequirePermission('orders.produce', 'orders.manage')
  @ApiOperation({ summary: 'Upload artwork, a proof or a reference', description: 'PNG, JPG or PDF up to 6 MB. Retry-safe with id.' })
  @ApiOkResponse({ type: OrderDto })
  upload(@CurrentUser() auth: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UploadOrderFileDto): Promise<OrderDto> {
    return this.production.uploadFile(auth, id, dto);
  }

  @Post(':id/files/:fileId/approval')
  @RequirePermission('orders.manage', 'orders.produce')
  @ApiOperation({ summary: 'Record the customer\'s approval of a proof' })
  @ApiOkResponse({ type: OrderDto })
  approve(@CurrentUser() auth: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Param('fileId', ParseUUIDPipe) fileId: string, @Body() dto: ApproveFileDto): Promise<OrderDto> {
    return this.production.approveFile(auth, id, fileId, dto);
  }

  @Post(':id/materials')
  @RequirePermission('orders.produce', 'orders.manage')
  @ApiOperation({ summary: 'Record materials used', description: 'Fabric, vinyl, ink, blanks: they leave stock at the costing method\'s cost and become the job\'s cost, so profit per job is real. Retry-safe with id.' })
  @ApiCreatedResponse({ type: OrderDto })
  materials(@CurrentUser() auth: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Body() dto: RecordMaterialsDto): Promise<OrderDto> {
    return this.production.recordMaterials(auth, id, dto);
  }
}
