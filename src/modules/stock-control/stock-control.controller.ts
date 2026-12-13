import { BadRequestException, Body, Controller, Get, Param, ParseUUIDPipe, Post, Put, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiCreatedResponse, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { AuthContext } from '../../auth/auth.types';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../auth/decorators/require-permission.decorator';
import { RequiresModule } from '../../auth/decorators/requires-module.decorator';
import { ApprovalQueueService } from './approval-queue.service';
import {
  CountQueryDto,
  CreateTransferDto,
  QueueDecisionDto,
  QueueItemDto,
  QUEUE_KINDS,
  type QueueKind,
  ReceiveTransferDto,
  RecordCountsDto,
  StartCountDto,
  StockCountDto,
  SubmitControlDto,
  TransferDto,
  TransferQueryDto,
} from './dto/stock-control.dto';
import { StockCountsService } from './stock-counts.service';
import { TransfersService } from './transfers.service';

@ApiTags('Stock counts')
@ApiBearerAuth()
@RequiresModule('inventory')
@Controller('stock-counts')
export class StockCountsController {
  constructor(private readonly counts: StockCountsService) {}

  @Get()
  @ApiOkResponse({ type: [StockCountDto] })
  list(@CurrentUser() auth: AuthContext, @Query() q: CountQueryDto): Promise<StockCountDto[]> {
    return this.counts.list(auth, q);
  }

  @Get(':id')
  @ApiOperation({ summary: 'A count', description: 'In blind counts, expected quantities are hidden from counters until it is submitted.' })
  @ApiOkResponse({ type: StockCountDto })
  get(@CurrentUser() auth: AuthContext, @Param('id', ParseUUIDPipe) id: string): Promise<StockCountDto> {
    return this.counts.get(auth, id);
  }

  @Post()
  @ApiOperation({ summary: 'Start a count', description: 'Whole branch, some categories, or chosen items. Shops stay open: sales during the count are accounted for.' })
  @ApiCreatedResponse({ type: StockCountDto })
  start(@CurrentUser() auth: AuthContext, @Body() dto: StartCountDto): Promise<StockCountDto> {
    return this.counts.start(auth, dto);
  }

  @Put(':id/lines')
  @ApiOperation({ summary: 'Record counts', description: 'Several counters can send lines; counting a line again replaces it. Send countedAt for counts made offline.' })
  @ApiOkResponse({ type: StockCountDto })
  record(@CurrentUser() auth: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Body() dto: RecordCountsDto): Promise<StockCountDto> {
    return this.counts.recordCounts(auth, id, dto);
  }

  @Post(':id/submit')
  @ApiOperation({ summary: 'Submit the count', description: 'Every difference needs a reason. Posted at once when the rules allow (or with a PIN), else queued for approval.' })
  @ApiOkResponse({ type: StockCountDto })
  submit(@CurrentUser() auth: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Body() dto: SubmitControlDto): Promise<StockCountDto> {
    return this.counts.submit(auth, id, dto.managerApproval);
  }

  @Post(':id/cancel')
  @ApiOkResponse({ type: StockCountDto })
  cancel(@CurrentUser() auth: AuthContext, @Param('id', ParseUUIDPipe) id: string): Promise<StockCountDto> {
    return this.counts.cancel(auth, id);
  }
}

@ApiTags('Transfers')
@ApiBearerAuth()
@RequiresModule('inventory')
@Controller('transfers')
export class TransfersController {
  constructor(private readonly transfers: TransfersService) {}

  @Get()
  @ApiOperation({ summary: 'Transfers', description: 'Filter by status (in_transit shows hours on the road) or branch (sending or receiving).' })
  @ApiOkResponse({ type: [TransferDto] })
  list(@CurrentUser() auth: AuthContext, @Query() q: TransferQueryDto): Promise<TransferDto[]> {
    return this.transfers.list(auth, q);
  }

  @Get(':id')
  @ApiOkResponse({ type: TransferDto })
  get(@CurrentUser() auth: AuthContext, @Param('id', ParseUUIDPipe) id: string): Promise<TransferDto> {
    return this.transfers.get(auth, id);
  }

  @Post()
  @RequirePermission('stock.transfer')
  @ApiOperation({ summary: 'Send stock to another branch', description: 'Leaves the sending branch now (or after approval) and is in transit until the receiving branch confirms.' })
  @ApiCreatedResponse({ type: TransferDto })
  create(@CurrentUser() auth: AuthContext, @Body() dto: CreateTransferDto): Promise<TransferDto> {
    return this.transfers.create(auth, dto);
  }

  @Post(':id/receive')
  @RequirePermission('stock.receive', 'stock.transfer')
  @ApiOperation({ summary: 'Confirm what arrived', description: 'Lines not listed arrived in full. Anything short needs a reason; the owner is alerted with its value.' })
  @ApiOkResponse({ type: TransferDto })
  receive(@CurrentUser() auth: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ReceiveTransferDto): Promise<TransferDto> {
    return this.transfers.receive(auth, id, dto);
  }

  @Post(':id/cancel')
  @RequirePermission('stock.transfer')
  @ApiOkResponse({ type: TransferDto })
  cancel(@CurrentUser() auth: AuthContext, @Param('id', ParseUUIDPipe) id: string): Promise<TransferDto> {
    return this.transfers.cancel(auth, id);
  }
}

@ApiTags('Approval queue')
@ApiBearerAuth()
@Controller('approval-queue')
export class ApprovalQueueController {
  constructor(private readonly queue: ApprovalQueueService) {}

  @Get()
  @ApiOperation({
    summary: 'Everything waiting for approval',
    description: 'Purchase orders, deliveries, stock counts and transfers, oldest first, each with what to look at and whether you may decide it.',
  })
  @ApiOkResponse({ type: [QueueItemDto] })
  list(@CurrentUser() auth: AuthContext): Promise<QueueItemDto[]> {
    return this.queue.list(auth);
  }

  @Post(':kind/:id')
  @RequirePermission('approvals.give')
  @ApiOperation({ summary: 'Approve or reject', description: 'kind: purchase_order, goods_receipt, stock_count or transfer. Rejecting needs a note. You cannot decide your own submission.' })
  decide(@CurrentUser() auth: AuthContext, @Param('kind') kind: string, @Param('id', ParseUUIDPipe) id: string, @Body() dto: QueueDecisionDto) {
    if (!(QUEUE_KINDS as readonly string[]).includes(kind)) throw new BadRequestException(`kind must be one of ${QUEUE_KINDS.join(', ')}`);
    return this.queue.decide(auth, kind as QueueKind, id, dto.decision === 'approve', dto.note);
  }
}
