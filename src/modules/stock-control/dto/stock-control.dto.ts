import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsIn, IsInt, IsISO8601, IsOptional, IsString, IsUUID, Matches, Max, MaxLength, Min, ValidateNested } from 'class-validator';
import { ManagerApprovalDto } from '../../sales/dto/sales.dto';

// ─── Stock counts ───────────────────────────────────────────────────────────────

export class StartCountDto {
  @IsOptional() @IsUUID() id?: string;
  @IsUUID() locationId!: string;
  @ApiProperty({ enum: ['all', 'categories', 'products'] })
  @IsIn(['all', 'categories', 'products']) scope!: 'all' | 'categories' | 'products';
  @IsOptional() @IsArray() @ArrayMaxSize(100) @IsString({ each: true }) categories?: string[];
  @IsOptional() @IsArray() @ArrayMaxSize(2000) @IsUUID('all', { each: true }) productIds?: string[];
  /** Counters don't see the expected number. Default: true. */
  @IsOptional() @IsBoolean() blind?: boolean;
  @IsOptional() @IsString() @MaxLength(500) note?: string;
}

export class CountLineInputDto {
  @IsUUID() productId!: string;
  /** In base units, or in unitId packs. */
  @IsInt() @Min(0) @Max(100_000_000) counted!: number;
  /** Counted in a pack size (e.g. 3 cartons): `counted` is then in packs. Mixed packs and loose units: send the total in base units. */
  @IsOptional() @IsUUID() unitId?: string;
  /** When it was counted (offline counts): sales after this moment are accounted for. */
  @IsOptional() @IsISO8601() countedAt?: string;
  @IsOptional() @IsString() @MaxLength(300) reason?: string;
}

export class RecordCountsDto {
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(2000) @ValidateNested({ each: true }) @Type(() => CountLineInputDto)
  lines!: CountLineInputDto[];
}

export class CountLineDto {
  productId!: string;
  productName!: string;
  unit!: string;
  @ApiProperty({ type: Number, nullable: true }) counted!: number | null;
  @ApiProperty({ type: Date, nullable: true }) countedAt!: Date | null;
  /** What the system expected when it was counted. Hidden (null) in blind counts for counters. */
  @ApiProperty({ type: Number, nullable: true }) expected!: number | null;
  @ApiProperty({ type: Number, nullable: true }) variance!: number | null;
  /** Variance at average cost. Null for roles that may not see costs. */
  @ApiProperty({ type: Number, nullable: true }) varianceValueMinor!: number | null;
  @ApiProperty({ type: String, nullable: true }) reason!: string | null;
}

export class StockCountDto {
  id!: string;
  number!: number;
  locationId!: string;
  locationName!: string;
  scope!: string;
  @ApiProperty({ type: [String] }) categories!: string[];
  blind!: boolean;
  @ApiProperty({ enum: ['counting', 'pending_approval', 'posted', 'rejected', 'cancelled'] }) status!: string;
  @ApiProperty({ type: String, nullable: true }) note!: string | null;
  startedBy!: string;
  startedAt!: Date;
  @ApiProperty({ type: Date, nullable: true }) submittedAt!: Date | null;
  @ApiProperty({ type: String, nullable: true }) decidedBy!: string | null;
  @ApiProperty({ type: String, nullable: true }) decisionNote!: string | null;
  linesTotal!: number;
  linesCounted!: number;
  /** Net variance value, for roles that may see costs. */
  @ApiProperty({ type: Number, nullable: true }) varianceValueMinor!: number | null;
  @ApiProperty({ type: [CountLineDto] }) lines!: CountLineDto[];
}

export class CountQueryDto {
  @IsOptional() @IsIn(['counting', 'pending_approval', 'posted', 'rejected', 'cancelled']) status?: string;
  @IsOptional() @IsUUID() locationId?: string;
}

export class SubmitControlDto {
  @IsOptional() @ValidateNested() @Type(() => ManagerApprovalDto) managerApproval?: ManagerApprovalDto;
}

// ─── Transfers ──────────────────────────────────────────────────────────────────

export class TransferItemInputDto {
  @IsUUID() productId!: string;
  @IsOptional() @IsUUID() unitId?: string;
  /** Send a particular batch; otherwise first-to-expire. */
  @IsOptional() @IsUUID() batchId?: string;
  @IsInt() @Min(1) @Max(10_000_000) quantity!: number;
}

export class CreateTransferDto {
  @IsOptional() @IsUUID() id?: string;
  @IsUUID() fromLocationId!: string;
  @IsUUID() toLocationId!: string;
  @IsOptional() @IsString() @MaxLength(500) note?: string;
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(300) @ValidateNested({ each: true }) @Type(() => TransferItemInputDto)
  items!: TransferItemInputDto[];
  @IsOptional() @ValidateNested() @Type(() => ManagerApprovalDto) managerApproval?: ManagerApprovalDto;
}

export class ReceiveLineDto {
  @IsUUID() lineId!: string;
  /** What actually arrived, in base units (at most what was sent). */
  @IsInt() @Min(0) @Max(100_000_000) quantityReceived!: number;
  /** Required when it differs from what was sent: "2 bags burst", "1 carton missing". */
  @IsOptional() @IsString() @MaxLength(300) reason?: string;
}

export class ReceiveTransferDto {
  /** Lines not listed are taken as fully received. */
  @IsOptional() @IsArray() @ArrayMaxSize(1000) @ValidateNested({ each: true }) @Type(() => ReceiveLineDto)
  lines?: ReceiveLineDto[];
}

export class TransferLineDto {
  id!: string;
  productId!: string;
  productName!: string;
  unit!: string;
  @ApiProperty({ type: String, nullable: true }) batchNumber!: string | null;
  @ApiProperty({ type: String, nullable: true }) expiryDate!: string | null;
  quantity!: number;
  @ApiProperty({ type: Number, nullable: true }) quantityReceived!: number | null;
  @ApiProperty({ type: String, nullable: true }) differenceReason!: string | null;
  /** Value of what didn't arrive. Null for roles that may not see costs. */
  @ApiProperty({ type: Number, nullable: true }) missingValueMinor!: number | null;
}

export class TransferDto {
  id!: string;
  number!: number;
  fromLocationId!: string;
  fromLocationName!: string;
  toLocationId!: string;
  toLocationName!: string;
  @ApiProperty({ enum: ['pending_approval', 'in_transit', 'received', 'rejected', 'cancelled'] }) status!: string;
  hasDifferences!: boolean;
  @ApiProperty({ type: String, nullable: true }) note!: string | null;
  createdBy!: string;
  createdAt!: Date;
  @ApiProperty({ type: Date, nullable: true }) sentAt!: Date | null;
  @ApiProperty({ type: Date, nullable: true }) receivedAt!: Date | null;
  /** Hours since it was sent, while in transit. */
  @ApiProperty({ type: Number, nullable: true }) hoursInTransit!: number | null;
  @ApiProperty({ type: [TransferLineDto] }) lines!: TransferLineDto[];
}

export class TransferQueryDto {
  @IsOptional() @IsIn(['pending_approval', 'in_transit', 'received', 'rejected', 'cancelled']) status?: string;
  @IsOptional() @IsUUID() locationId?: string;
}

// ─── Starting stock batch details ───────────────────────────────────────────────

export class BatchSplitDto {
  @IsInt() @Min(1) @Max(100_000_000) quantity!: number;
  @IsOptional() @IsString() @MaxLength(60) batchNumber?: string;
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'expiryDate must be YYYY-MM-DD' }) expiryDate!: string;
}

export class SetBatchDetailsDto {
  /** Split the starting stock into the real batches on the shelf. Must add up to at most what it holds. */
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(50) @ValidateNested({ each: true }) @Type(() => BatchSplitDto)
  batches!: BatchSplitDto[];
}

// ─── Approval queue ─────────────────────────────────────────────────────────────

export const QUEUE_KINDS = ['purchase_order', 'goods_receipt', 'stock_count', 'transfer'] as const;
export type QueueKind = (typeof QUEUE_KINDS)[number];

export class QueueItemDto {
  @ApiProperty({ enum: QUEUE_KINDS }) kind!: QueueKind;
  id!: string;
  number!: number;
  title!: string;
  submittedBy!: string;
  submittedByName!: string;
  submittedAt!: Date;
  /** Null for roles that may not see costs. */
  @ApiProperty({ type: Number, nullable: true }) valueMinor!: number | null;
  /** Things to look at (differences from the order, large variances…). */
  @ApiProperty({ type: [String] }) flags!: string[];
  /** Whether the viewer may approve it (has the permission and didn't submit it). */
  canDecide!: boolean;
}

export class QueueDecisionDto {
  @ApiProperty({ enum: ['approve', 'reject'] }) @IsIn(['approve', 'reject']) decision!: 'approve' | 'reject';
  /** Required when rejecting. */
  @IsOptional() @IsString() @MaxLength(500) note?: string;
}

export class QueueParamsDto {
  @ApiPropertyOptional({ enum: QUEUE_KINDS }) @IsIn(QUEUE_KINDS) kind!: QueueKind;
}
