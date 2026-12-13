import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsOptional, IsUUID } from 'class-validator';

export class InventoryDashboardQueryDto {
  /** One branch, or omit for all branches. */
  @IsOptional() @IsUUID()
  locationId?: string;
}

export class InventoryDashboardDto {
  /** Value of available stock. Null for roles that may not see costs. */
  @ApiProperty({ type: Number, nullable: true })
  stockValueMinor!: number | null;

  /** Items at or below their reorder level, but not out. */
  lowStock!: number;
  outOfStock!: number;
  /** Batches with stock that expire within their warning window. */
  expiringSoon!: number;
  /** Batches past expiry still holding stock. */
  expired!: number;
  /** Batches with damaged or quarantined stock waiting to be dealt with. */
  damagedOrQuarantined!: number;
  /** Submissions waiting for approval (the approval queue arrives in phase 2). */
  pendingApproval!: number;
}

export const BATCH_FILTERS = ['all', 'available', 'expiring', 'expired', 'damaged', 'quarantine'] as const;

export class BatchesQueryDto {
  @IsOptional() @IsUUID() locationId?: string;
  @IsOptional() @IsUUID() productId?: string;

  @ApiPropertyOptional({ enum: BATCH_FILTERS })
  @IsOptional() @IsIn(BATCH_FILTERS)
  status?: (typeof BATCH_FILTERS)[number];
}

export class BatchDto {
  id!: string;
  productId!: string;
  productName!: string;
  unit!: string;
  locationId!: string;
  locationName!: string;

  @ApiProperty({ type: String, nullable: true })
  batchNumber!: string | null;

  @ApiProperty({ type: String, nullable: true })
  expiryDate!: string | null;

  /** Negative once expired. Null without an expiry date. */
  @ApiProperty({ type: Number, nullable: true })
  daysToExpiry!: number | null;

  @ApiProperty({ enum: ['ok', 'expiring', 'expired', 'no_expiry'] })
  expiryStatus!: 'ok' | 'expiring' | 'expired' | 'no_expiry';

  available!: number;
  damaged!: number;
  quarantine!: number;

  /** Per base unit. Null for roles that may not see costs. */
  @ApiProperty({ type: Number, nullable: true })
  unitCostMinor!: number | null;

  @ApiProperty({ type: Number, nullable: true })
  valueMinor!: number | null;

  @ApiProperty({ type: String, nullable: true })
  supplierName!: string | null;

  source!: string;
  receivedAt!: Date;
}
