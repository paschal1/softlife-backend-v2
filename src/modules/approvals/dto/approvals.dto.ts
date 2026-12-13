import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsIn, IsInt, IsISO8601, IsObject, IsOptional, IsUUID, Max, Min, ValidateNested } from 'class-validator';
import { ManagerApprovalDto } from '../../sales/dto/sales.dto';
import { APPROVAL_ACTION_KEYS, type ApprovalAction } from '../approval-rules';

export class CreateApprovalDto {
  @ApiProperty({ enum: APPROVAL_ACTION_KEYS })
  @IsIn(APPROVAL_ACTION_KEYS)
  action!: ApprovalAction;

  @ValidateNested() @Type(() => ManagerApprovalDto)
  managerApproval!: ManagerApprovalDto;

  /** What is being approved, recorded with the approval (e.g. { valueMinor, productId }). */
  @IsOptional() @IsObject()
  context?: Record<string, unknown>;
}

export class ApprovalDto {
  /** Quote this when reporting the action (e.g. on a cart event). Valid 30 minutes. */
  approvalId!: string;

  @ApiProperty({ enum: APPROVAL_ACTION_KEYS })
  action!: ApprovalAction;

  approverId!: string;
  approverName!: string;
  expiresAt!: Date;
}

export class CartItemDto {
  @IsUUID()
  productId!: string;

  @IsInt() @Min(1) @Max(1_000_000)
  quantity!: number;
}

export class CartEventDto {
  /** Client-generated UUIDv7: resending is a safe no-op. */
  @IsUUID()
  id!: string;

  @ApiProperty({ enum: ['item_removed', 'sale_cleared'] })
  @IsIn(['item_removed', 'sale_cleared'])
  type!: 'item_removed' | 'sale_cleared';

  @IsOptional() @IsUUID()
  registerSessionId?: string;

  /** Value of what was removed or cleared, in minor units. */
  @IsInt() @Min(0) @Max(100_000_000_000)
  valueMinor!: number;

  @IsOptional() @IsArray() @ArrayMaxSize(200)
  @ValidateNested({ each: true }) @Type(() => CartItemDto)
  items?: CartItemDto[];

  /** From POST /approvals, when a manager approved it at the till. */
  @IsOptional() @IsUUID()
  approvalId?: string;

  @IsOptional() @IsISO8601()
  occurredAt?: string;
}

export class CartEventResultDto {
  id!: string;
  /** The approval rules required a manager for this. */
  approvalRequired!: boolean;
  /** A valid approval covered it. Unapproved ones alert the owner. */
  approved!: boolean;
}

export class ApprovalRuleDto {
  @ApiProperty({ enum: APPROVAL_ACTION_KEYS })
  action!: ApprovalAction;
  label!: string;

  /** The role permission that lets someone do this without asking (if any). */
  @ApiProperty({ type: String, nullable: true })
  permission!: string | null;

  /** False = always on (e.g. voids). */
  configurable!: boolean;

  @ApiProperty({ enum: ['percent', 'amount'], nullable: true })
  threshold!: 'percent' | 'amount' | null;

  enabled!: boolean;

  /** Only needs approval above this (percent of the sale, or minor units). Null = always. */
  @ApiProperty({ type: Number, nullable: true })
  above!: number | null;
}

export class UpdateApprovalRuleDto {
  @IsOptional() enabled?: boolean;

  @ApiPropertyOptional({ type: Number, nullable: true })
  @IsOptional() @IsInt() @Min(0)
  above?: number | null;
}

export class UpdateApprovalRulesDto {
  /** Only the actions to change, e.g. { "discount": { "enabled": true, "above": 10 } }. */
  @ApiProperty({ type: Object })
  @IsObject()
  rules!: Partial<Record<ApprovalAction, UpdateApprovalRuleDto>>;
}
