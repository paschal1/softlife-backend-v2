import { ITEM_TYPES, type ItemType } from '../../../database/database.types';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';

const MAX_PRICE_MINOR = 100_000_000_000; // 1 billion major units per unit

export class OpeningStockDto {
  @IsUUID()
  locationId!: string;

  /** YYYY-MM-DD; required when the product tracks batches. */
  @IsOptional() @IsString() @MaxLength(10)
  expiryDate?: string;

  @IsOptional() @IsString() @MaxLength(60)
  batchNumber?: string;

  @IsInt() @Min(1) @Max(1_000_000)
  quantity!: number;
}

export class PackSizeInputDto {
  /** e.g. "strip", "pack", "carton". */
  @IsString() @IsNotEmpty() @MaxLength(40)
  name!: string;

  /** How many BASE units are in one, e.g. 10 tablets in a strip. */
  @IsInt() @Min(2) @Max(1_000_000)
  factor!: number;

  @IsOptional() @IsString() @MaxLength(64)
  barcode?: string;

  /** Price when sold in this size. Omit if it isn't sold this way. */
  @IsOptional() @IsInt() @Min(0) @Max(MAX_PRICE_MINOR)
  sellingPriceMinor?: number;

  @IsOptional() @IsInt() @Min(0) @Max(MAX_PRICE_MINOR)
  wholesalePriceMinor?: number;

  /** The size suppliers deliver in. */
  @IsOptional() @IsBoolean()
  isPurchaseUnit?: boolean;

  /** The size stock is shown in on screens. */
  @IsOptional() @IsBoolean()
  isDisplayUnit?: boolean;
}

export class UpdatePackSizeDto {
  @IsOptional() @IsString() @IsNotEmpty() @MaxLength(40) name?: string;
  @ApiProperty({ type: String, nullable: true, required: false })
  @IsOptional() @IsString() @MaxLength(64) barcode?: string | null;
  @ApiProperty({ type: Number, nullable: true, required: false })
  @IsOptional() @IsInt() @Min(0) @Max(MAX_PRICE_MINOR) sellingPriceMinor?: number | null;
  @ApiProperty({ type: Number, nullable: true, required: false })
  @IsOptional() @IsInt() @Min(0) @Max(MAX_PRICE_MINOR) wholesalePriceMinor?: number | null;
  /** The number in a pack can't change once set (past stock depends on it): add a new size and deactivate this one. */
  @IsOptional() @IsBoolean() isActive?: boolean;
}

export class PackSizeDto {
  id!: string;
  name!: string;
  factor!: number;
  @ApiProperty({ type: String, nullable: true }) barcode!: string | null;
  @ApiProperty({ type: Number, nullable: true }) sellingPriceMinor!: number | null;
  @ApiProperty({ type: Number, nullable: true }) wholesalePriceMinor!: number | null;
  isActive!: boolean;
}

export class CreateProductDto {
  /** Optional client-generated UUIDv7: resubmitting returns the existing product. */
  @IsOptional() @IsUUID()
  id?: string;

  /** e.g. "Pure Water (Bag of 20 sachets)" */
  @IsString() @IsNotEmpty() @MaxLength(120)
  name!: string;

  @IsOptional() @IsString() @IsNotEmpty() @MaxLength(60)
  sku?: string;

  /** Scanned code. Unique within the business. */
  @IsOptional() @IsString() @IsNotEmpty() @MaxLength(60)
  barcode?: string;

  /** For browsing on the POS, e.g. "Water", "Drinks", "Toiletries". */
  @IsOptional() @IsString() @IsNotEmpty() @MaxLength(60)
  category?: string;

  /** What one unit is: bag, pack, bottle, crate, piece... Defaults to "piece". */
  @IsOptional() @IsString() @IsNotEmpty() @MaxLength(30)
  unit?: string;

  /** Retail price per unit, in minor units. */
  @IsInt() @Min(0) @Max(MAX_PRICE_MINOR)
  sellingPriceMinor!: number;

  /** Price for wholesale orders/customers, in minor units. */
  @IsOptional() @IsInt() @Min(0) @Max(MAX_PRICE_MINOR)
  wholesalePriceMinor?: number;

  /** What one unit costs you, in minor units. Hidden from cashiers and drivers. */
  @IsOptional() @IsInt() @Min(0) @Max(MAX_PRICE_MINOR)
  costPriceMinor?: number;

  /** False for services or items you don't count (e.g. "Delivery fee"). Cannot be changed later. */
  @IsOptional() @IsBoolean()
  tracksStock?: boolean;

  /** Alert when stock at a branch falls to this level. */
  @IsOptional() @IsInt() @Min(0) @Max(1_000_000)
  reorderLevel?: number;

  /** Stock already on the shelf when the product is added, per branch. */
  @IsOptional() @IsArray() @ArrayMaxSize(50)
  @ValidateNested({ each: true }) @Type(() => OpeningStockDto)
  openingStock?: OpeningStockDto[];

  /** Decides where the item appears; pre-sets the switches below. Default: resale. */
  @ApiPropertyOptional({ enum: ITEM_TYPES })
  @IsOptional() @IsIn(ITEM_TYPES)
  itemType?: ItemType;

  /** Sold at the till. Default from the type. */
  @IsOptional() @IsBoolean()
  isSellable?: boolean;

  /** Bought from suppliers. Default from the type. */
  @IsOptional() @IsBoolean()
  isPurchasable?: boolean;

  /** Track batches and expiry dates (sold first-to-expire). */
  @IsOptional() @IsBoolean()
  tracksBatches?: boolean;

  /** Warn this many days before expiry. Default: the business setting. */
  @IsOptional() @IsInt() @Min(1) @Max(730)
  expiryWarningDays?: number;

  /** Pack sizes built from the base unit (`unit`). */
  @IsOptional() @IsArray() @ArrayMaxSize(10)
  @ValidateNested({ each: true }) @Type(() => PackSizeInputDto)
  packSizes?: PackSizeInputDto[];
}

/**
 * Send only the fields to change. Fields that may be cleared (sku, barcode, category,
 * wholesalePriceMinor, reorderLevel) accept null to clear them.
 */
export class UpdateProductDto {
  @ValidateIf((o: UpdateProductDto) => o.name !== undefined)
  @IsString() @IsNotEmpty() @MaxLength(120)
  name?: string;

  @ApiProperty({ type: String, nullable: true, required: false })
  @IsOptional() @IsString() @IsNotEmpty() @MaxLength(60)
  sku?: string | null;


  @ApiProperty({ type: Boolean, nullable: true, required: false })
  @IsOptional() @IsBoolean()
  tracksStock?: boolean; // cannot be changed once set

  @ApiProperty({ type: String, nullable: true, required: false })
  @IsOptional() @IsString() @IsNotEmpty() @MaxLength(60)
  barcode?: string | null;

  @ApiProperty({ type: String, nullable: true, required: false })
  @IsOptional() @IsString() @IsNotEmpty() @MaxLength(60)
  category?: string | null;

  @ValidateIf((o: UpdateProductDto) => o.unit !== undefined)
  @IsString() @IsNotEmpty() @MaxLength(30)
  unit?: string;

  @ValidateIf((o: UpdateProductDto) => o.sellingPriceMinor !== undefined)
  @IsInt() @Min(0) @Max(MAX_PRICE_MINOR)
  sellingPriceMinor?: number;

  @ApiProperty({ type: Number, nullable: true, required: false })
  @IsOptional() @IsInt() @Min(0) @Max(MAX_PRICE_MINOR)
  wholesalePriceMinor?: number | null;

  @ValidateIf((o: UpdateProductDto) => o.costPriceMinor !== undefined)
  @IsInt() @Min(0) @Max(MAX_PRICE_MINOR)
  costPriceMinor?: number;

  @ApiProperty({ type: Number, nullable: true, required: false })
  @IsOptional() @IsInt() @Min(0) @Max(1_000_000)
  reorderLevel?: number | null;

  /** Deactivated products disappear from the POS but stay in history and reports. */
  @ValidateIf((o: UpdateProductDto) => o.isActive !== undefined)
  @IsBoolean()
  isActive?: boolean;

  @ApiPropertyOptional({ enum: ITEM_TYPES })
  @IsOptional() @IsIn(ITEM_TYPES)
  itemType?: ItemType;

  @IsOptional() @IsBoolean() isSellable?: boolean;
  @IsOptional() @IsBoolean() isPurchasable?: boolean;
  @IsOptional() @IsBoolean() tracksBatches?: boolean;

  @ApiProperty({ type: Number, nullable: true, required: false })
  @IsOptional() @IsInt() @Min(1) @Max(730)
  expiryWarningDays?: number | null;

  /** A pack size of this product, or null for the base unit. */
  @ApiProperty({ type: String, nullable: true, required: false })
  @IsOptional() @IsUUID()
  purchaseUnitId?: string | null;

  @ApiProperty({ type: String, nullable: true, required: false })
  @IsOptional() @IsUUID()
  displayUnitId?: string | null;
}

export class ListProductsQueryDto {
  /** Matches name or SKU (contains), or barcode (exact). */
  @IsOptional() @IsString() @MaxLength(100)
  search?: string;

  /** Exact barcode match, for scanners. */
  @IsOptional() @IsString() @MaxLength(60)
  barcode?: string;

  @IsOptional() @IsString() @MaxLength(60)
  category?: string;

  /** Include stock on hand at this branch (the POS passes its own branch). */
  @IsOptional() @IsUUID()
  locationId?: string;

  @IsOptional() @IsIn(['true', 'false'])
  includeInactive?: 'true' | 'false';

  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(200)
  limit?: number;

  @IsOptional() @IsString() @MaxLength(300)
  cursor?: string;
}

// ─── Responses ──────────────────────────────────────────────────────────────────

export class ProductDto {
  id!: string;
  name!: string;

  @ApiProperty({ type: String, nullable: true })
  sku!: string | null;

  @ApiProperty({ type: String, nullable: true })
  barcode!: string | null;

  @ApiProperty({ type: String, nullable: true })
  category!: string | null;

  unit!: string;
  sellingPriceMinor!: number;

  @ApiProperty({ type: Number, nullable: true })
  wholesalePriceMinor!: number | null;

  /** Null for cashiers and drivers. */
  @ApiProperty({ type: Number, nullable: true })
  costPriceMinor!: number | null;

  tracksStock!: boolean;

  @ApiProperty({ type: Number, nullable: true })
  reorderLevel!: number | null;

  isActive!: boolean;
  createdAt!: Date;
  updatedAt!: Date;

  /** Stock at the requested locationId; null when no locationId was given or stock isn't tracked. */
  @ApiProperty({ type: Number, nullable: true })
  stockQuantity!: number | null;

  @ApiProperty({ enum: ITEM_TYPES })
  itemType!: ItemType;
  isSellable!: boolean;
  isPurchasable!: boolean;
  tracksBatches!: boolean;

  @ApiProperty({ type: Number, nullable: true })
  expiryWarningDays!: number | null;

  /** Weighted average cost per base unit. Null for roles that may not see costs. */
  @ApiProperty({ type: Number, nullable: true })
  averageCostMinor!: number | null;

  @ApiProperty({ type: [PackSizeDto] })
  packSizes!: PackSizeDto[];

  @ApiProperty({ type: String, nullable: true })
  purchaseUnitId!: string | null;

  @ApiProperty({ type: String, nullable: true })
  displayUnitId!: string | null;

  /** When found by scanning a pack size's barcode: that pack size. */
  @ApiProperty({ type: String, nullable: true, required: false })
  scannedPackSizeId?: string | null;
}

export class ProductStockAtLocationDto {
  locationId!: string;
  locationName!: string;
  quantity!: number;
}

export class ProductDetailDto extends ProductDto {
  @ApiProperty({ type: [ProductStockAtLocationDto] })
  stockByLocation!: ProductStockAtLocationDto[];
}

export class ProductPageDto {
  @ApiProperty({ type: [ProductDto] })
  items!: ProductDto[];

  @ApiProperty({ type: String, nullable: true })
  nextCursor!: string | null;
}
