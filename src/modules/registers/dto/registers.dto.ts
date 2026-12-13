import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { ManagerApprovalDto } from '../../sales/dto/sales.dto';
import {
  ValidateNested,
  IsBoolean,
  IsIn,
  IsInt,
  IsISO8601,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

/** Largest amount accepted in one field (10 billion major units). Catches major-vs-minor unit mix-ups early. */
const MAX_MINOR = 1_000_000_000_000;

// ─── Requests ───────────────────────────────────────────────────────────────────

export class CreateRegisterDto {
  @IsUUID()
  locationId!: string;

  /** e.g. "Front Counter", "Till 2" */
  @IsString() @IsNotEmpty() @MaxLength(80)
  name!: string;
}

/** Send only what changes. */
export class UpdateRegisterDto {
  @IsOptional() @IsString() @IsNotEmpty() @MaxLength(80)
  name?: string;

  /** A register with an open session can't be deactivated. */
  @IsOptional() @IsBoolean()
  isActive?: boolean;
}

export class ClockInDto {
  /** Cash in the till at the start of the shift, in minor units (e.g. ₦5,000 = 500000). */
  @IsInt() @Min(0) @Max(MAX_MINOR)
  openingFloatMinor!: number;

  /**
   * Optional client-generated UUIDv7 for this session. Retrying with the same id
   * returns the original session instead of failing, so a flaky connection can't
   * cause a double clock-in.
   */
  @IsOptional() @IsUUID()
  sessionId?: string;
}

export const MANUAL_CASH_MOVEMENTS = ['pay_in', 'pay_out'] as const;
export type ManualCashMovement = (typeof MANUAL_CASH_MOVEMENTS)[number];

export class CreateCashMovementDto {
  @ApiProperty({ enum: MANUAL_CASH_MOVEMENTS, description: 'pay_in adds cash to the till; pay_out removes it' })
  @IsIn(MANUAL_CASH_MOVEMENTS)
  kind!: ManualCashMovement;

  /** Always positive, in minor units. Direction comes from `kind`. */
  @IsInt() @Min(1) @Max(MAX_MINOR)
  amountMinor!: number;

  /** Required. e.g. "Diesel for generator", "Change from owner". */
  @IsString() @IsNotEmpty() @MaxLength(300)
  reason!: string;

  /** Optional client-generated UUIDv7 for safe retries. */
  @IsOptional() @IsUUID()
  id?: string;

  /** When the approval rules require it (large pay-outs), a manager's PIN. */
  @IsOptional() @ValidateNested() @Type(() => ManagerApprovalDto)
  managerApproval?: ManagerApprovalDto;
}

export class CloseSessionDto {
  /** Cash physically counted in the till at end of shift, in minor units. */
  @IsInt() @Min(0) @Max(MAX_MINOR)
  countedCashMinor!: number;

  /** Staff explanation, especially useful when there is a variance. */
  @IsOptional() @IsString() @MaxLength(500)
  note?: string;

  /** When the approval rules require it (closing with a flagged variance), a manager's PIN. */
  @IsOptional() @ValidateNested() @Type(() => ManagerApprovalDto)
  managerApproval?: ManagerApprovalDto;
}

export class ListRegistersQueryDto {
  @IsOptional() @IsUUID()
  locationId?: string;
}

export class ListSessionsQueryDto {
  @IsOptional() @IsUUID()
  registerId?: string;

  /** Owners and managers only; cashiers and drivers always see just their own sessions. */
  @IsOptional() @IsUUID()
  userId?: string;

  @ApiPropertyOptional({ enum: ['open', 'closed'] })
  @IsOptional() @IsIn(['open', 'closed'])
  status?: 'open' | 'closed';

  /** Sessions opened at or after this time (ISO 8601). */
  @IsOptional() @IsISO8601()
  from?: string;

  /** Sessions opened before this time (ISO 8601). */
  @IsOptional() @IsISO8601()
  to?: string;

  /** Only sessions with a flagged EOD variance. */
  @IsOptional() @IsIn(['true', 'false'])
  flagged?: 'true' | 'false';

  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(200)
  limit?: number;

  /** Opaque cursor from a previous page's `nextCursor`. */
  @IsOptional() @IsString() @MaxLength(200)
  cursor?: string;
}

// ─── Responses ──────────────────────────────────────────────────────────────────

export class RegisterCurrentSessionDto {
  id!: string;
  staffId!: string;
  staffName!: string;
  openedAt!: Date;
  openingFloatMinor!: number;
}

export class RegisterStatusDto {
  id!: string;
  name!: string;
  locationId!: string;
  isActive!: boolean;

  @ApiProperty({ enum: ['open', 'closed'] })
  status!: 'open' | 'closed';

  @ApiProperty({ type: RegisterCurrentSessionDto, nullable: true })
  currentSession!: RegisterCurrentSessionDto | null;

  @ApiProperty({ type: Date, nullable: true })
  lastClosedAt!: Date | null;
}

export class CashBreakdownDto {
  openingFloatMinor!: number;
  payInsMinor!: number;
  /** Positive magnitude of cash paid out. */
  payOutsMinor!: number;
  cashSalesMinor!: number;
  /** Positive magnitude of cash refunded. */
  cashRefundsMinor!: number;
  walletTopUpsMinor!: number;
  debtRepaymentsMinor!: number;
  /** Cash handed in by drivers from pay-on-delivery orders. */
  deliveryCashMinor!: number;
  /** What should be in the till now: all cash in minus all cash out. */
  expectedCashMinor!: number;
}

export class RegisterSessionSummaryDto {
  id!: string;
  registerId!: string;
  registerName!: string;
  locationId!: string;
  staffId!: string;
  staffName!: string;

  @ApiProperty({ enum: ['open', 'closed'] })
  status!: 'open' | 'closed';

  openingFloatMinor!: number;
  openedAt!: Date;

  @ApiProperty({ type: Date, nullable: true })
  closedAt!: Date | null;

  @ApiProperty({ type: String, nullable: true })
  closedById!: string | null;

  @ApiProperty({ type: Number, nullable: true })
  expectedCashMinor!: number | null;

  @ApiProperty({ type: Number, nullable: true })
  countedCashMinor!: number | null;

  /** counted − expected. Negative = short, positive = over. Null while open. */
  @ApiProperty({ type: Number, nullable: true })
  varianceMinor!: number | null;

  varianceFlagged!: boolean;

  @ApiProperty({ type: String, nullable: true })
  closingNote!: string | null;
}

export class SalesByMethodDto {
  cashMinor!: number;
  transferMinor!: number;
  cardMinor!: number;
  mobileMoneyMinor!: number;
  walletMinor!: number;
  creditMinor!: number;
  /** Still to be collected at the door or at pickup. */
  payOnDeliveryMinor!: number;
}

export class SessionSalesSummaryDto {
  /** Completed (not voided) sales in this session. */
  count!: number;
  totalMinor!: number;
  voidedCount!: number;
  /** Payment mix of completed sales (EOD-01). */
  byMethod!: SalesByMethodDto;
}

/** The EOD report: session summary, sales and payment mix, and everything that moved through the till. */
export class RegisterSessionReportDto extends RegisterSessionSummaryDto {
  sales!: SessionSalesSummaryDto;
  cash!: CashBreakdownDto;
}

export class CurrentSessionResponseDto {
  /** Null when the caller is not clocked in; the POS should show the clock-in screen. */
  @ApiProperty({ type: RegisterSessionReportDto, nullable: true })
  session!: RegisterSessionReportDto | null;
}

export class RegisterSessionPageDto {
  @ApiProperty({ type: [RegisterSessionSummaryDto] })
  items!: RegisterSessionSummaryDto[];

  /** Pass as `cursor` to get the next page. Null on the last page. */
  @ApiProperty({ type: String, nullable: true })
  nextCursor!: string | null;
}

export class CashMovementDto {
  id!: string;
  registerSessionId!: string;

  @ApiProperty({ enum: MANUAL_CASH_MOVEMENTS })
  kind!: ManualCashMovement;

  /** Signed: negative for pay-outs. */
  amountMinor!: number;
  reason!: string;
  createdById!: string;
  createdAt!: Date;
}
