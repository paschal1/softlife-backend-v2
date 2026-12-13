import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsIn, IsInt, IsNotEmpty, IsOptional, IsString, IsUUID, Matches, Max, MaxLength, Min, ValidateNested } from 'class-validator';
import { PURCHASE_ORDER_STATUSES, type PurchaseOrderStatus } from '../../../database/database.types';
import { ManagerApprovalDto } from '../../sales/dto/sales.dto';

const MAX_MINOR = 1_000_000_000_000;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

// ─── Purchase orders ────────────────────────────────────────────────────────────

export class PurchaseOrderLineInputDto {
  @IsUUID() productId!: string;
  /** Ordered in a pack size (carton). Quantity and price are then per pack. Default: the product's purchase unit. */
  @IsOptional() @IsUUID() unitId?: string;
  @IsInt() @Min(1) @Max(10_000_000) quantity!: number;
  /** Agreed price per unit ordered. Omit to use the last price paid to this supplier. */
  @IsOptional() @IsInt() @Min(0) @Max(MAX_MINOR) unitPriceMinor?: number;
}

export class CreatePurchaseOrderDto {
  @IsOptional() @IsUUID() id?: string;
  @IsUUID() supplierId!: string;
  /** The branch receiving the delivery. */
  @IsUUID() locationId!: string;
  @IsOptional() @Matches(DATE, { message: 'expectedDate must be YYYY-MM-DD' }) expectedDate?: string;
  @IsOptional() @IsString() @MaxLength(1000) note?: string;
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(300) @ValidateNested({ each: true }) @Type(() => PurchaseOrderLineInputDto)
  lines!: PurchaseOrderLineInputDto[];
  /** Submit straight away (otherwise it stays a draft). */
  @IsOptional() @IsBoolean() submit?: boolean;
  @IsOptional() @ValidateNested() @Type(() => ManagerApprovalDto) managerApproval?: ManagerApprovalDto;
}

/** Drafts and rejected orders only. Lines, if sent, replace all lines. */
export class UpdatePurchaseOrderDto {
  @IsOptional() @Matches(DATE) expectedDate?: string | null;
  @IsOptional() @IsString() @MaxLength(1000) note?: string | null;
  @IsOptional() @IsArray() @ArrayMinSize(1) @ArrayMaxSize(300) @ValidateNested({ each: true }) @Type(() => PurchaseOrderLineInputDto)
  lines?: PurchaseOrderLineInputDto[];
}

export class SubmitDto {
  /** A manager's PIN on the spot, instead of waiting in the approval queue. */
  @IsOptional() @ValidateNested() @Type(() => ManagerApprovalDto) managerApproval?: ManagerApprovalDto;
}

export class DecisionDto {
  /** Required when rejecting. */
  @IsOptional() @IsString() @MaxLength(500) note?: string;
}

export class PurchaseOrderQueryDto {
  @ApiPropertyOptional({ enum: PURCHASE_ORDER_STATUSES })
  @IsOptional() @IsIn(PURCHASE_ORDER_STATUSES) status?: PurchaseOrderStatus;
  @IsOptional() @IsUUID() supplierId?: string;
}

export class SuggestionQueryDto {
  @IsUUID() locationId!: string;
  /** Prefer what this supplier sells (and their last prices). */
  @IsOptional() @IsUUID() supplierId?: string;
}

export class PurchaseOrderLineDto {
  id!: string;
  lineNo!: number;
  productId!: string;
  productName!: string;
  @ApiProperty({ type: String, nullable: true }) unitId!: string | null;
  unitName!: string;
  unitFactor!: number;
  quantity!: number;
  unitPriceMinor!: number;
  lineTotalMinor!: number;
  receivedQuantity!: number;
}

export class PurchaseOrderDto {
  id!: string;
  number!: number;
  supplierId!: string;
  supplierName!: string;
  locationId!: string;
  locationName!: string;
  @ApiProperty({ enum: PURCHASE_ORDER_STATUSES }) status!: PurchaseOrderStatus;
  @ApiProperty({ type: String, nullable: true }) expectedDate!: string | null;
  @ApiProperty({ type: String, nullable: true }) note!: string | null;
  totalMinor!: number;
  createdBy!: string;
  createdAt!: Date;
  @ApiProperty({ type: Date, nullable: true }) submittedAt!: Date | null;
  @ApiProperty({ type: String, nullable: true }) decidedBy!: string | null;
  @ApiProperty({ type: String, nullable: true }) decisionNote!: string | null;
  @ApiProperty({ type: Date, nullable: true }) sentAt!: Date | null;
  @ApiProperty({ type: [PurchaseOrderLineDto] }) lines!: PurchaseOrderLineDto[];
}

export class SuggestedLineDto {
  productId!: string;
  productName!: string;
  /** Available now at the branch, in base units. */
  available!: number;
  reorderLevel!: number;
  @ApiProperty({ type: String, nullable: true }) unitId!: string | null;
  unitName!: string;
  /** Suggested quantity in unitName (enough to reach twice the reorder level). */
  quantity!: number;
  @ApiProperty({ type: Number, nullable: true }) unitPriceMinor!: number | null;
}

// ─── Goods receipts ─────────────────────────────────────────────────────────────

export class GoodsReceiptLineInputDto {
  @IsUUID() productId!: string;
  @IsOptional() @IsUUID() unitId?: string;
  /** Good units received, in unitId (or base units). */
  @IsInt() @Min(0) @Max(10_000_000) quantity!: number;
  /** Arrived damaged (goes straight to Damaged). */
  @IsOptional() @IsInt() @Min(0) @Max(10_000_000) damagedQuantity?: number;
  /** Per unit received. Omit to use the order's price, else the average cost. */
  @IsOptional() @IsInt() @Min(0) @Max(MAX_MINOR) unitCostMinor?: number;
  @IsOptional() @IsString() @MaxLength(60) batchNumber?: string;
  @IsOptional() @Matches(DATE, { message: 'expiryDate must be YYYY-MM-DD' }) expiryDate?: string;
  /** The order line this delivers against. */
  @IsOptional() @IsUUID() purchaseOrderLineId?: string;
}

export class CreateGoodsReceiptDto {
  @IsOptional() @IsUUID() id?: string;
  @IsUUID() locationId!: string;
  @IsOptional() @IsUUID() supplierId?: string;
  /** Only when the supplier isn't in the list (no bill is raised then). */
  @IsOptional() @IsString() @MaxLength(120) supplierName?: string;
  @IsOptional() @IsUUID() purchaseOrderId?: string;
  @IsOptional() @IsString() @MaxLength(60) invoiceNumber?: string;
  /** The supplier's invoice total; the bill raised. Omit to bill the received cost. */
  @IsOptional() @IsInt() @Min(0) @Max(MAX_MINOR) invoiceTotalMinor?: number;
  /** Opening stock on go-live day: no supplier, no bill. */
  @IsOptional() @IsBoolean() opening?: boolean;
  @IsOptional() @IsString() @MaxLength(1000) note?: string;
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(300) @ValidateNested({ each: true }) @Type(() => GoodsReceiptLineInputDto)
  lines!: GoodsReceiptLineInputDto[];
  @IsOptional() @ValidateNested() @Type(() => ManagerApprovalDto) managerApproval?: ManagerApprovalDto;
}

export class ReceiptDifferenceDto {
  @ApiProperty({ enum: ['short', 'over', 'price', 'damaged', 'not_ordered'] }) kind!: string;
  productName!: string;
  message!: string;
}

export class GoodsReceiptLineDto {
  lineNo!: number;
  productId!: string;
  productName!: string;
  unitName!: string;
  unitFactor!: number;
  quantity!: number;
  damagedQuantity!: number;
  @ApiProperty({ type: Number, nullable: true }) unitCostMinor!: number | null;
  @ApiProperty({ type: String, nullable: true }) batchNumber!: string | null;
  @ApiProperty({ type: String, nullable: true }) expiryDate!: string | null;
  @ApiProperty({ type: String, nullable: true }) purchaseOrderLineId!: string | null;
}

export class GoodsReceiptDto {
  id!: string;
  number!: number;
  locationId!: string;
  locationName!: string;
  @ApiProperty({ type: String, nullable: true }) supplierId!: string | null;
  @ApiProperty({ type: String, nullable: true }) supplierName!: string | null;
  @ApiProperty({ type: String, nullable: true }) purchaseOrderId!: string | null;
  @ApiProperty({ type: Number, nullable: true }) purchaseOrderNumber!: number | null;
  @ApiProperty({ type: String, nullable: true }) invoiceNumber!: string | null;
  @ApiProperty({ type: Number, nullable: true }) invoiceTotalMinor!: number | null;
  /** Value of the goods at the prices given. Null for roles that may not see costs. */
  @ApiProperty({ type: Number, nullable: true }) valueMinor!: number | null;
  opening!: boolean;
  @ApiProperty({ enum: ['pending_approval', 'posted', 'rejected'] }) status!: string;
  @ApiProperty({ type: String, nullable: true }) note!: string | null;
  submittedBy!: string;
  createdAt!: Date;
  @ApiProperty({ type: String, nullable: true }) decidedBy!: string | null;
  @ApiProperty({ type: String, nullable: true }) decisionNote!: string | null;
  /** Things the approver should look at: short, over, different price, damaged, not on the order. */
  @ApiProperty({ type: [ReceiptDifferenceDto] }) differences!: ReceiptDifferenceDto[];
  @ApiProperty({ type: [GoodsReceiptLineDto] }) lines!: GoodsReceiptLineDto[];
}

export class GoodsReceiptQueryDto {
  @IsOptional() @IsIn(['pending_approval', 'posted', 'rejected']) status?: 'pending_approval' | 'posted' | 'rejected';
  @IsOptional() @IsUUID() supplierId?: string;
  @IsOptional() @IsUUID() purchaseOrderId?: string;
}

export class RejectDto {
  @IsString() @IsNotEmpty() @MaxLength(500) note!: string;
}
