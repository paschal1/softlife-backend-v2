import { ApiProperty } from '@nestjs/swagger';
import { ArrayUnique, IsArray, IsBoolean, IsIn, IsInt, IsNotEmpty, IsOptional, IsString, IsUUID, Max, MaxLength, Min, ValidateIf } from 'class-validator';

export class CreateTaxDto {
  /** Printed on receipts, e.g. "VAT". */
  @IsString() @IsNotEmpty() @MaxLength(60)
  name!: string;

  @ApiProperty({ enum: ['percent', 'fixed'] })
  @IsIn(['percent', 'fixed'])
  rateType!: 'percent' | 'fixed';

  /** For percent: basis points, 750 = 7.5%. */
  @ValidateIf((o: CreateTaxDto) => o.rateType === 'percent')
  @IsInt() @Min(0) @Max(10_000)
  rateBps?: number;

  /** For fixed: amount per unit sold, in minor units. */
  @ValidateIf((o: CreateTaxDto) => o.rateType === 'fixed')
  @IsInt() @Min(0) @Max(100_000_000_000)
  amountMinor?: number;

  @ApiProperty({ enum: ['inclusive', 'exclusive'], description: 'inclusive: already in the shelf price; exclusive: added at checkout' })
  @IsIn(['inclusive', 'exclusive'])
  application!: 'inclusive' | 'exclusive';

  @ApiProperty({ enum: ['all', 'categories', 'products'], required: false })
  @IsOptional() @IsIn(['all', 'categories', 'products'])
  scope?: 'all' | 'categories' | 'products';

  /** For scope "categories", e.g. ["Drinks", "Toiletries"] (leave medicines out to exempt them). */
  @IsOptional() @IsArray() @ArrayUnique() @IsString({ each: true })
  categories?: string[];

  /** For scope "products". */
  @IsOptional() @IsArray() @ArrayUnique() @IsUUID('all', { each: true })
  productIds?: string[];
}

/** Send only what changes. Changing a tax never alters past sales: each sale keeps a snapshot. */
export class UpdateTaxDto {
  @IsOptional() @IsString() @IsNotEmpty() @MaxLength(60) name?: string;
  @IsOptional() @IsInt() @Min(0) @Max(10_000) rateBps?: number;
  @IsOptional() @IsInt() @Min(0) @Max(100_000_000_000) amountMinor?: number;
  @ApiProperty({ enum: ['inclusive', 'exclusive'], required: false })
  @IsOptional() @IsIn(['inclusive', 'exclusive']) application?: 'inclusive' | 'exclusive';
  @ApiProperty({ enum: ['all', 'categories', 'products'], required: false })
  @IsOptional() @IsIn(['all', 'categories', 'products']) scope?: 'all' | 'categories' | 'products';
  @IsOptional() @IsArray() @ArrayUnique() @IsString({ each: true }) categories?: string[];
  @IsOptional() @IsArray() @ArrayUnique() @IsUUID('all', { each: true }) productIds?: string[];
  @IsOptional() @IsBoolean() isActive?: boolean;
}

export class TaxDto {
  id!: string;
  name!: string;
  @ApiProperty({ enum: ['percent', 'fixed'] }) rateType!: 'percent' | 'fixed';
  @ApiProperty({ type: Number, nullable: true }) rateBps!: number | null;
  @ApiProperty({ type: Number, nullable: true }) amountMinor!: number | null;
  @ApiProperty({ enum: ['inclusive', 'exclusive'] }) application!: 'inclusive' | 'exclusive';
  @ApiProperty({ enum: ['all', 'categories', 'products'] }) scope!: 'all' | 'categories' | 'products';
  @ApiProperty({ type: [String] }) categories!: string[];
  @ApiProperty({ type: [String] }) productIds!: string[];
  isActive!: boolean;
  /** e.g. "A ₦1,000.00 item: customer pays ₦1,075.00 (₦75.00 VAT)". */
  example!: string;
}
