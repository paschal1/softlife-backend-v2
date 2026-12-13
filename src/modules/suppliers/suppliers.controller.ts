import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiCreatedResponse, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { AuthContext } from '../../auth/auth.types';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../auth/decorators/require-permission.decorator';
import { RequiresModule } from '../../auth/decorators/requires-module.decorator';
import {
  CreateSupplierDto,
  SupplierDetailDto,
  SupplierDto,
  SupplierPaymentDto,
  SupplierQueryDto,
  SupplierReturnDto,
  SupplierReturnResultDto,
  UpdateSupplierDto,
} from './dto/suppliers.dto';
import { SuppliersService } from './suppliers.service';

@ApiTags('Suppliers & payables')
@ApiBearerAuth()
@RequiresModule('inventory')
@Controller('suppliers')
export class SuppliersController {
  constructor(private readonly suppliers: SuppliersService) {}

  @Get()
  @RequirePermission('suppliers.manage', 'payables.pay')
  @ApiOperation({ summary: 'Suppliers', description: 'With what we owe each. owed=true lists only suppliers we owe, most overdue first (the payables list).' })
  @ApiOkResponse({ type: [SupplierDto] })
  list(@Query() q: SupplierQueryDto): Promise<SupplierDto[]> {
    return this.suppliers.list(q);
  }

  @Get(':id')
  @RequirePermission('suppliers.manage', 'payables.pay')
  @ApiOperation({ summary: 'Supplier, with open bills, recent payments and the items they supply' })
  @ApiOkResponse({ type: SupplierDetailDto })
  get(@CurrentUser() auth: AuthContext, @Param('id', ParseUUIDPipe) id: string): Promise<SupplierDetailDto> {
    return this.suppliers.get(auth, id);
  }

  @Post()
  @RequirePermission('suppliers.manage')
  @ApiOperation({ summary: 'Add a supplier' })
  @ApiCreatedResponse({ type: SupplierDto })
  create(@CurrentUser() auth: AuthContext, @Body() dto: CreateSupplierDto): Promise<SupplierDto> {
    return this.suppliers.create(auth, dto);
  }

  @Patch(':id')
  @RequirePermission('suppliers.manage')
  @ApiOperation({ summary: 'Edit or deactivate a supplier' })
  @ApiOkResponse({ type: SupplierDto })
  update(@CurrentUser() auth: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateSupplierDto): Promise<SupplierDto> {
    return this.suppliers.update(auth, id, dto);
  }

  @Post(':id/payments')
  @RequirePermission('payables.pay')
  @ApiOperation({ summary: 'Record a payment to a supplier', description: 'Settles their oldest bills first. Retry-safe with id.' })
  @ApiCreatedResponse({ type: SupplierDetailDto })
  pay(@CurrentUser() auth: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Body() dto: SupplierPaymentDto): Promise<SupplierDetailDto> {
    return this.suppliers.recordPayment(auth, id, dto);
  }

  @Post(':id/returns')
  @RequirePermission('suppliers.manage')
  @ApiOperation({
    summary: 'Return stock to a supplier',
    description: 'Typically expired or damaged batches. The stock leaves and the supplier owes us a credit (their agreed amount, or the stock\'s cost). Follows the stock-adjustment approval rule.',
  })
  @ApiCreatedResponse({ type: SupplierReturnResultDto })
  returnGoods(@CurrentUser() auth: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Body() dto: SupplierReturnDto): Promise<SupplierReturnResultDto> {
    return this.suppliers.returnGoods(auth, id, dto);
  }
}
