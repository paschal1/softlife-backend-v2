import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiConflictResponse, ApiCreatedResponse, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { AuthContext } from '../../auth/auth.types';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../auth/decorators/require-permission.decorator';
import {
  CreateProductDto,
  ListProductsQueryDto,
  PackSizeInputDto,
  ProductDetailDto,
  ProductPageDto,
  UpdatePackSizeDto,
  UpdateProductDto,
} from './dto/products.dto';
import { ProductsService } from './products.service';

@ApiTags('Products')
@ApiBearerAuth()
@Controller('products')
export class ProductsController {
  constructor(private readonly products: ProductsService) {}

  @Get()
  @ApiOperation({
    summary: 'Search, scan or browse products (POS-01)',
    description: 'Alphabetical, paginated. Pass locationId to include stock on hand at that branch. Cost prices are hidden from cashiers and drivers.',
  })
  @ApiOkResponse({ type: ProductPageDto })
  list(@CurrentUser() auth: AuthContext, @Query() query: ListProductsQueryDto): Promise<ProductPageDto> {
    return this.products.list(auth, query);
  }

  @Get('categories')
  @ApiOperation({ summary: 'Categories in use, for the POS browse tabs' })
  @ApiOkResponse({ type: [String] })
  categories(): Promise<string[]> {
    return this.products.categories();
  }

  @Get(':id')
  @ApiOperation({ summary: 'One product with stock at every branch' })
  @ApiOkResponse({ type: ProductDetailDto })
  get(@CurrentUser() auth: AuthContext, @Param('id', ParseUUIDPipe) id: string): Promise<ProductDetailDto> {
    return this.products.get(auth, id);
  }

  @Post()
  @RequirePermission('products.manage')
  @ApiOperation({ summary: 'Add a product', description: 'Optionally with opening stock per branch. Retry-safe with id.' })
  @ApiCreatedResponse({ type: ProductDetailDto })
  @ApiConflictResponse({ description: 'Name, SKU or barcode already used' })
  create(@CurrentUser() auth: AuthContext, @Body() dto: CreateProductDto): Promise<ProductDetailDto> {
    return this.products.create(auth, dto);
  }

  @Patch(':id')
  @RequirePermission('products.manage')
  @ApiOperation({
    summary: 'Edit a product or change its price',
    description: 'Send only changed fields. Every change, prices especially, is recorded in the audit log with before and after values. Use isActive: false to retire a product.',
  })
  @ApiOkResponse({ type: ProductDetailDto })
  update(@CurrentUser() auth: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateProductDto): Promise<ProductDetailDto> {
    return this.products.update(auth, id, dto);
  }

  @Post(':id/pack-sizes')
  @RequirePermission('products.manage')
  @ApiOperation({ summary: 'Add a pack size', description: 'e.g. strip = 10 tablets, carton = 20 packs; with its own barcode and price if sold that way.' })
  @ApiCreatedResponse({ type: ProductDetailDto })
  addPackSize(@CurrentUser() auth: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Body() dto: PackSizeInputDto): Promise<ProductDetailDto> {
    return this.products.addPackSize(auth, id, dto);
  }

  @Patch(':id/pack-sizes/:unitId')
  @RequirePermission('products.manage')
  @ApiOperation({ summary: 'Change or deactivate a pack size', description: 'The number in a pack is fixed once created: add a new size and deactivate this one.' })
  @ApiOkResponse({ type: ProductDetailDto })
  updatePackSize(
    @CurrentUser() auth: AuthContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('unitId', ParseUUIDPipe) unitId: string,
    @Body() dto: UpdatePackSizeDto,
  ): Promise<ProductDetailDto> {
    return this.products.updatePackSize(auth, id, unitId, dto);
  }
}
