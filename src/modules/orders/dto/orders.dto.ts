import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsIn, IsInt, IsISO8601, IsNotEmpty, IsOptional, IsString, IsUUID, Matches, Max, MaxLength, Min, ValidateNested,
} from 'class-validator';

const MAX_MINOR = 1_000_000_000_000;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
export const ORDER_STATUSES = ['quote', 'confirmed', 'in_production', 'ready', 'delivered', 'cancelled'] as const;
export const ORDER_PAYMENT_METHODS = ['cash', 'transfer', 'card', 'mobile_money'] as const;
export type OrderPaymentMethod = (typeof ORDER_PAYMENT_METHODS)[number];

export class BreakdownEntryDto {
  /** A size or colour, e.g. "M", "XL", "Navy". */
  @IsString() @IsNotEmpty() @MaxLength(40) label!: string;
  @IsInt() @Min(1) @Max(1_000_000) quantity!: number;
}

export class OrderLineInputDto {
  /** A catalogue item, if this line is one (a blank polo, a mug). Custom work needs no product. */
  @IsOptional() @IsUUID() productId?: string;
  /** What the customer is buying: "Embroidered polo, navy, front logo". */
  @IsString() @IsNotEmpty() @MaxLength(300) description!: string;
  @IsInt() @Min(1) @Max(1_000_000) quantity!: number;
  @IsInt() @Min(0) @Max(MAX_MINOR) unitPriceMinor!: number;
  @IsOptional() @IsInt() @Min(0) @Max(MAX_MINOR) discountMinor?: number;
  /** Sizes or colours; must add up to the quantity: [{label:"M",quantity:25}, ...]. */
  @IsOptional() @IsArray() @ArrayMaxSize(60) @ValidateNested({ each: true }) @Type(() => BreakdownEntryDto)
  breakdown?: BreakdownEntryDto[];
  /** Logo, text, placement, colours: what the production team needs to know. */
  @IsOptional() @IsString() @MaxLength(1000) customisation?: string;
}

export class CreateOrderDto {
  /** Client-generated UUIDv7: retrying is a safe no-op. */
  @IsOptional() @IsUUID() id?: string;
  @IsUUID() customerId!: string;
  /** The branch doing the work. Default: the one you're signed in at. */
  @IsOptional() @IsUUID() locationId?: string;
  /** e.g. "Staff polos for Acme Ltd". */
  @IsOptional() @IsString() @MaxLength(200) title?: string;
  @IsOptional() @IsString() @MaxLength(2000) note?: string;
  /** When the customer needs it. */
  @IsOptional() @Matches(DATE, { message: 'dueDate must be YYYY-MM-DD' }) dueDate?: string;
  /** How long this quote stands. */
  @IsOptional() @Matches(DATE, { message: 'validUntil must be YYYY-MM-DD' }) validUntil?: string;
  @ApiPropertyOptional({ enum: ['pickup', 'delivery'] }) @IsOptional() @IsIn(['pickup', 'delivery']) deliveryMethod?: 'pickup' | 'delivery';
  @IsOptional() @IsString() @MaxLength(500) deliveryAddress?: string;
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(100) @ValidateNested({ each: true }) @Type(() => OrderLineInputDto)
  lines!: OrderLineInputDto[];
}

/** Quotes only. Send only what changes; lines, if sent, replace all lines. */
export class UpdateOrderDto {
  @IsOptional() @IsString() @MaxLength(200) title?: string | null;
  @IsOptional() @IsString() @MaxLength(2000) note?: string | null;
  @IsOptional() @Matches(DATE) dueDate?: string | null;
  @IsOptional() @Matches(DATE) validUntil?: string | null;
  @IsOptional() @IsIn(['pickup', 'delivery']) deliveryMethod?: 'pickup' | 'delivery';
  @IsOptional() @IsString() @MaxLength(500) deliveryAddress?: string | null;
  @IsOptional() @IsArray() @ArrayMinSize(1) @ArrayMaxSize(100) @ValidateNested({ each: true }) @Type(() => OrderLineInputDto)
  lines?: OrderLineInputDto[];
}

export class ConfirmOrderDto {
  /** Start without the deposit. Needs the "start without deposit" permission. */
  @IsOptional() @IsBoolean() waiveDeposit?: boolean;
}

export class OrderPaymentDto {
  @IsOptional() @IsUUID() id?: string;
  @IsInt() @Min(1) @Max(MAX_MINOR) amountMinor!: number;
  @ApiProperty({ enum: ORDER_PAYMENT_METHODS }) @IsIn(ORDER_PAYMENT_METHODS) method!: OrderPaymentMethod;
  /** Transfer reference, POS slip… */
  @IsOptional() @IsString() @MaxLength(100) reference?: string;
  @IsOptional() @IsString() @MaxLength(500) note?: string;
  @IsOptional() @IsISO8601() occurredAt?: string;
}

export class DeliverOrderDto {
  @IsOptional() @IsString() @MaxLength(500) note?: string;
  /** Hand over with a balance still owing. Needs the "start without deposit" permission. */
  @IsOptional() @IsBoolean() waiveBalance?: boolean;
}

export class CancelOrderDto {
  @IsString() @IsNotEmpty() @MaxLength(500) reason!: string;
  /** Required when money was paid: how it is being given back. */
  @ApiPropertyOptional({ enum: ORDER_PAYMENT_METHODS }) @IsOptional() @IsIn(ORDER_PAYMENT_METHODS) refundMethod?: OrderPaymentMethod;
}

export class OrderQueryDto {
  @ApiPropertyOptional({ enum: ORDER_STATUSES }) @IsOptional() @IsIn(ORDER_STATUSES) status?: (typeof ORDER_STATUSES)[number];
  @IsOptional() @IsUUID() customerId?: string;
  /** Only jobs past their due date and not yet ready. */
  @IsOptional() @IsIn(['true', 'false']) late?: 'true' | 'false';
  /** Only orders with money still owing. */
  @IsOptional() @IsIn(['true', 'false']) owing?: 'true' | 'false';
  /** Order number or title. */
  @IsOptional() @IsString() @MaxLength(100) search?: string;
}

export class OrderSettingsDto {
  /** Share of the total asked before work starts. */
  depositPercent!: number;
  /** The production stages every new order gets, in order. */
  @ApiProperty({ type: [String] }) stages!: string[];
}

export class UpdateOrderSettingsDto {
  @IsOptional() @IsInt() @Min(0) @Max(100) depositPercent?: number;
  @IsOptional() @IsArray() @ArrayMinSize(1) @ArrayMaxSize(15) @IsString({ each: true }) @MaxLength(60, { each: true }) stages?: string[];
}

// ─── Production ─────────────────────────────────────────────────────────────────

export class UpdateStageDto {
  @ApiPropertyOptional({ enum: ['pending', 'in_progress', 'done', 'skipped'] })
  @IsOptional() @IsIn(['pending', 'in_progress', 'done', 'skipped']) status?: 'pending' | 'in_progress' | 'done' | 'skipped';
  @ApiProperty({ type: String, nullable: true, required: false }) @IsOptional() @IsUUID() assignedTo?: string | null;
  @ApiProperty({ type: String, nullable: true, required: false }) @IsOptional() @Matches(DATE) dueDate?: string | null;
  @IsOptional() @IsString() @MaxLength(500) note?: string | null;
}

export class UploadOrderFileDto {
  @IsUUID() @IsOptional() id?: string;
  @ApiProperty({ enum: ['artwork', 'proof', 'reference', 'other'] }) @IsIn(['artwork', 'proof', 'reference', 'other']) kind!: 'artwork' | 'proof' | 'reference' | 'other';
  @IsString() @IsNotEmpty() @MaxLength(150) filename!: string;
  /** PNG, JPEG or PDF, base64 (a data: URL is fine), up to 6 MB. */
  @IsString() @IsNotEmpty() @MaxLength(8_500_000) contentBase64!: string;
}

export class ApproveFileDto {
  /** How the customer approved: "WhatsApp, 14:05", "signed proof collected". */
  @IsOptional() @IsString() @MaxLength(300) note?: string;
}

export class MaterialItemDto {
  @IsUUID() productId!: string;
  @IsOptional() @IsUUID() unitId?: string;
  /** Use a particular batch; otherwise first-to-expire / costing order. */
  @IsOptional() @IsUUID() batchId?: string;
  @IsInt() @Min(1) @Max(10_000_000) quantity!: number;
}

export class RecordMaterialsDto {
  /** Client-generated UUIDv7: retrying is a safe no-op. */
  @IsOptional() @IsUUID() id?: string;
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(100) @ValidateNested({ each: true }) @Type(() => MaterialItemDto)
  items!: MaterialItemDto[];
}

// ─── Output ─────────────────────────────────────────────────────────────────────

export class OrderLineDto {
  id!: string;
  lineNo!: number;
  @ApiProperty({ type: String, nullable: true }) productId!: string | null;
  description!: string;
  quantity!: number;
  unitPriceMinor!: number;
  discountMinor!: number;
  lineTotalMinor!: number;
  @ApiProperty({ type: [BreakdownEntryDto] }) breakdown!: BreakdownEntryDto[];
  @ApiProperty({ type: String, nullable: true }) customisation!: string | null;
}

export class OrderPaymentOutDto {
  id!: string;
  @ApiProperty({ enum: ['payment', 'refund'] }) type!: string;
  amountMinor!: number;
  method!: string;
  @ApiProperty({ type: String, nullable: true }) reference!: string | null;
  @ApiProperty({ type: String, nullable: true }) note!: string | null;
  occurredAt!: Date;
}

export class OrderStageDto {
  id!: string;
  position!: number;
  name!: string;
  @ApiProperty({ enum: ['pending', 'in_progress', 'done', 'skipped'] }) status!: string;
  @ApiProperty({ type: String, nullable: true }) assignedTo!: string | null;
  @ApiProperty({ type: String, nullable: true }) assignedToName!: string | null;
  @ApiProperty({ type: String, nullable: true }) dueDate!: string | null;
  @ApiProperty({ type: String, nullable: true }) note!: string | null;
  @ApiProperty({ type: Date, nullable: true }) startedAt!: Date | null;
  @ApiProperty({ type: Date, nullable: true }) completedAt!: Date | null;
}

export class OrderFileDto {
  id!: string;
  @ApiProperty({ enum: ['artwork', 'proof', 'reference', 'other'] }) kind!: string;
  filename!: string;
  contentType!: string;
  sizeBytes!: number;
  /** Signed link, valid 15 minutes. */
  downloadUrl!: string;
  @ApiProperty({ type: Date, nullable: true }) approvedAt!: Date | null;
  @ApiProperty({ type: String, nullable: true }) approvalNote!: string | null;
  createdAt!: Date;
}

export class OrderMaterialDto {
  id!: string;
  productId!: string;
  productName!: string;
  quantity!: number;
  unit!: string;
  /** Null for roles that may not see costs. */
  @ApiProperty({ type: Number, nullable: true }) costMinor!: number | null;
  createdAt!: Date;
}

export class OrderSummaryDto {
  id!: string;
  number!: number;
  customerId!: string;
  customerName!: string;
  @ApiProperty({ type: String, nullable: true }) title!: string | null;
  @ApiProperty({ enum: ORDER_STATUSES }) status!: string;
  @ApiProperty({ type: String, nullable: true }) dueDate!: string | null;
  isLate!: boolean;
  totalMinor!: number;
  paidMinor!: number;
  balanceMinor!: number;
  @ApiProperty({ enum: ['unpaid', 'deposit_paid', 'part_paid', 'paid', 'overpaid'] }) paymentStatus!: string;
  depositRequiredMinor!: number;
  createdAt!: Date;
}

export class OrderDto extends OrderSummaryDto {
  locationId!: string;
  @ApiProperty({ type: String, nullable: true }) note!: string | null;
  @ApiProperty({ type: String, nullable: true }) validUntil!: string | null;
  @ApiProperty({ enum: ['pickup', 'delivery'] }) deliveryMethod!: string;
  @ApiProperty({ type: String, nullable: true }) deliveryAddress!: string | null;
  subtotalMinor!: number;
  discountMinor!: number;
  taxMinor!: number;
  taxIncludedMinor!: number;
  /** Materials used on the job. Null for roles that may not see costs. */
  @ApiProperty({ type: Number, nullable: true }) materialsCostMinor!: number | null;
  /** Sales (tax excluded) minus materials. Same visibility. */
  @ApiProperty({ type: Number, nullable: true }) profitMinor!: number | null;
  @ApiProperty({ type: Date, nullable: true }) confirmedAt!: Date | null;
  @ApiProperty({ type: Date, nullable: true }) readyAt!: Date | null;
  @ApiProperty({ type: Date, nullable: true }) deliveredAt!: Date | null;
  @ApiProperty({ type: String, nullable: true }) deliveryNote!: string | null;
  @ApiProperty({ type: String, nullable: true }) cancelReason!: string | null;
  @ApiProperty({ type: [OrderLineDto] }) lines!: OrderLineDto[];
  @ApiProperty({ type: [OrderPaymentOutDto] }) payments!: OrderPaymentOutDto[];
  @ApiProperty({ type: [OrderStageDto] }) stages!: OrderStageDto[];
  @ApiProperty({ type: [OrderFileDto] }) files!: OrderFileDto[];
  @ApiProperty({ type: [OrderMaterialDto] }) materials!: OrderMaterialDto[];
}
