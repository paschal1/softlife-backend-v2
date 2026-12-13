import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsIn, IsInt, IsISO8601, IsNotEmpty, IsOptional, IsString, IsUUID, Max, MaxLength, Min, ValidateIf } from 'class-validator';
import { REPAYMENT_METHODS, type RepaymentMethod } from '../../../database/database.types';
import { AGING_BUCKETS, type AgingBucket } from '../aging';

export class RecordRepaymentDto {
  /** Optional client-generated UUIDv7: resubmitting is a safe no-op. */
  @IsOptional() @IsUUID()
  id?: string;

  /** Amount paid, in minor units. Cannot exceed what the customer owes. */
  @IsInt() @Min(1) @Max(100_000_000_000)
  amountMinor!: number;

  @ApiProperty({
    enum: REPAYMENT_METHODS,
    description: "cash goes into the caller's open till; transfer needs the reference; wallet takes it from the customer's wallet",
  })
  @IsIn(REPAYMENT_METHODS)
  method!: RepaymentMethod;

  /** Transfer reference (required for transfers) or POS slip number. */
  @ValidateIf((o: RecordRepaymentDto) => o.method === 'transfer' || o.reference !== undefined)
  @IsString() @IsNotEmpty() @MaxLength(100)
  reference?: string;

  @IsOptional() @IsString() @MaxLength(300)
  note?: string;

  /** Pay a specific debt. Omit to clear the oldest debts first. */
  @IsOptional() @IsUUID()
  debtRecordId?: string;
}

export class CustomerDebtsQueryDto {
  @ApiPropertyOptional({ enum: ['open', 'all'], description: 'open (default) or all, including settled and voided' })
  @IsOptional() @IsIn(['open', 'all'])
  status?: 'open' | 'all';
}

export class AgingQueryDto {
  /** Age debts as of this moment. Defaults to now. */
  @IsOptional() @IsISO8601()
  asOf?: string;

  /** Only customers with debt in this bucket or older. */
  @ApiPropertyOptional({ enum: AGING_BUCKETS })
  @IsOptional() @IsIn(AGING_BUCKETS)
  minBucket?: AgingBucket;
}

export class RepaymentsQueryDto {
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(200)
  limit?: number;

  @IsOptional() @IsString() @MaxLength(200)
  cursor?: string;
}

// ─── Responses ──────────────────────────────────────────────────────────────────

export class AgingTotalsDto {
  days0to30!: number;
  days31to60!: number;
  days61to90!: number;
  days90plus!: number;
  totalMinor!: number;
}

export class DebtDto {
  id!: string;
  saleId!: string;
  saleNumber!: number;
  amountMinor!: number;
  paidMinor!: number;
  outstandingMinor!: number;

  @ApiProperty({ enum: ['open', 'settled', 'voided'] })
  status!: 'open' | 'settled' | 'voided';

  createdAt!: Date;
  ageDays!: number;

  /** YYYY-MM-DD, fixed when the credit was given. Null = no due date. */
  @ApiProperty({ type: String, nullable: true })
  dueDate!: string | null;

  /** Days past the due date; 0 when not yet due or settled. */
  daysOverdue!: number;

  @ApiProperty({ enum: AGING_BUCKETS })
  bucket!: AgingBucket;
}

export class CustomerDebtsDto {
  customerId!: string;
  customerName!: string;
  outstandingMinor!: number;
  /** Part of what is owed that is past its due date. */
  overdueMinor!: number;
  aging!: AgingTotalsDto;

  @ApiProperty({ type: [DebtDto] })
  debts!: DebtDto[];
}

export class RepaymentAllocationDto {
  debtRecordId!: string;
  saleId!: string;
  saleNumber!: number;
  amountMinor!: number;
}

export class RepaymentDto {
  id!: string;
  customerId!: string;
  amountMinor!: number;

  @ApiProperty({ enum: REPAYMENT_METHODS })
  method!: RepaymentMethod;

  @ApiProperty({ type: String, nullable: true })
  reference!: string | null;

  @ApiProperty({ type: String, nullable: true })
  note!: string | null;

  @ApiProperty({ type: String, nullable: true })
  registerSessionId!: string | null;

  createdById!: string;
  createdByName!: string;
  createdAt!: Date;

  /** Which debts this payment cleared. */
  @ApiProperty({ type: [RepaymentAllocationDto] })
  allocations!: RepaymentAllocationDto[];
}

export class RepaymentResultDto {
  repayment!: RepaymentDto;
  /** What the customer still owes after this payment. */
  outstandingAfterMinor!: number;
  replayed!: boolean;
}

export class RepaymentPageDto {
  @ApiProperty({ type: [RepaymentDto] })
  items!: RepaymentDto[];

  @ApiProperty({ type: String, nullable: true })
  nextCursor!: string | null;
}

export class AgingCustomerDto extends AgingTotalsDto {
  customerId!: string;
  customerName!: string;

  @ApiProperty({ type: String, nullable: true })
  phone!: string | null;

  openDebts!: number;
  oldestDays!: number;
  overdueMinor!: number;
  /** The most days any of their debts is past due. */
  mostDaysOverdue!: number;
}

export class AgingReportDto {
  asOf!: Date;
  totals!: AgingTotalsDto;
  overdueMinor!: number;

  /** Most urgent first: most days overdue, then oldest debt, then largest amount. */
  @ApiProperty({ type: [AgingCustomerDto] })
  customers!: AgingCustomerDto[];
}
