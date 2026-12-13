import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsEmail, IsIn, IsInt, IsISO8601, IsNotEmpty, IsOptional, IsString, IsUUID, Matches, Max, MaxLength, Min, ValidateNested } from 'class-validator';
import { PHONE_PATTERN } from '../../../auth/dto/auth.dto';
import { STOCK_CONDITIONS, SUPPLIER_PAYMENT_METHODS, type StockCondition, type SupplierPaymentMethod } from '../../../database/database.types';
import { ManagerApprovalDto } from '../../sales/dto/sales.dto';

const MAX_MINOR = 1_000_000_000_000;

export class CreateSupplierDto {
  @IsString() @IsNotEmpty() @MaxLength(120) name!: string;
  @IsOptional() @IsString() @MaxLength(120) contactName?: string;
  @IsOptional() @Matches(PHONE_PATTERN, { message: 'phone must be a valid phone number' }) phone?: string;
  @IsOptional() @IsEmail() @MaxLength(254) email?: string;
  @IsOptional() @IsString() @MaxLength(500) address?: string;
  @IsOptional() @IsString() @MaxLength(100) bankName?: string;
  @IsOptional() @IsString() @MaxLength(120) accountName?: string;
  @IsOptional() @Matches(/^[0-9A-Za-z-]{4,34}$/, { message: 'accountNumber must be 4–34 letters, digits or dashes' }) accountNumber?: string;
  /** Days we have to pay their invoices. */
  @IsOptional() @IsInt() @Min(0) @Max(365) paymentTermsDays?: number;
  @IsOptional() @IsString() @MaxLength(1000) notes?: string;
}

/** Send only what changes; null clears a field. */
export class UpdateSupplierDto {
  @IsOptional() @IsString() @IsNotEmpty() @MaxLength(120) name?: string;
  @IsOptional() @IsString() @MaxLength(120) contactName?: string | null;
  @IsOptional() @Matches(PHONE_PATTERN, { message: 'phone must be a valid phone number' }) phone?: string | null;
  @IsOptional() @IsEmail() @MaxLength(254) email?: string | null;
  @IsOptional() @IsString() @MaxLength(500) address?: string | null;
  @IsOptional() @IsString() @MaxLength(100) bankName?: string | null;
  @IsOptional() @IsString() @MaxLength(120) accountName?: string | null;
  @IsOptional() @Matches(/^[0-9A-Za-z-]{4,34}$/) accountNumber?: string | null;
  @ApiProperty({ type: Number, nullable: true, required: false })
  @IsOptional() @IsInt() @Min(0) @Max(365) paymentTermsDays?: number | null;
  @IsOptional() @IsString() @MaxLength(1000) notes?: string | null;
  /** Deactivate instead of deleting: past orders and bills keep them. */
  @IsOptional() @IsBoolean() isActive?: boolean;
}

export class SupplierDto {
  id!: string;
  name!: string;
  @ApiProperty({ type: String, nullable: true }) contactName!: string | null;
  @ApiProperty({ type: String, nullable: true }) phone!: string | null;
  @ApiProperty({ type: String, nullable: true }) email!: string | null;
  @ApiProperty({ type: String, nullable: true }) address!: string | null;
  @ApiProperty({ type: String, nullable: true }) bankName!: string | null;
  @ApiProperty({ type: String, nullable: true }) accountName!: string | null;
  @ApiProperty({ type: String, nullable: true }) accountNumber!: string | null;
  @ApiProperty({ type: Number, nullable: true }) paymentTermsDays!: number | null;
  @ApiProperty({ type: String, nullable: true }) notes!: string | null;
  isActive!: boolean;
  /** What we owe them now (negative = they owe us / we paid ahead). */
  balanceMinor!: number;
  overdueMinor!: number;
}

export class OpenBillDto {
  id!: string;
  amountMinor!: number;
  outstandingMinor!: number;
  @ApiProperty({ type: String, nullable: true }) dueDate!: string | null;
  daysOverdue!: number;
  @ApiProperty({ type: String, nullable: true }) reference!: string | null;
  occurredAt!: Date;
}

export class SupplierTransactionDto {
  id!: string;
  @ApiProperty({ enum: ['bill', 'payment', 'credit'] }) type!: string;
  /** Positive: what this did to the amount owed (bills raise it, payments and credits lower it). */
  effectMinor!: number;
  @ApiProperty({ type: String, nullable: true }) method!: string | null;
  @ApiProperty({ type: String, nullable: true }) reference!: string | null;
  @ApiProperty({ type: String, nullable: true }) note!: string | null;
  occurredAt!: Date;
}

export class SupplierProductDto {
  productId!: string;
  productName!: string;
  @ApiProperty({ type: String, nullable: true }) supplierCode!: string | null;
  /** Per base unit. Null for roles that may not see costs. */
  @ApiProperty({ type: Number, nullable: true }) lastUnitCostMinor!: number | null;
  @ApiProperty({ type: Date, nullable: true }) lastReceivedAt!: Date | null;
}

export class SupplierDetailDto extends SupplierDto {
  @ApiProperty({ type: [OpenBillDto] }) openBills!: OpenBillDto[];
  @ApiProperty({ type: [SupplierTransactionDto] }) recentTransactions!: SupplierTransactionDto[];
  @ApiProperty({ type: [SupplierProductDto] }) products!: SupplierProductDto[];
}

export class SupplierQueryDto {
  @IsOptional() @IsString() @MaxLength(100) search?: string;
  @IsOptional() @IsIn(['true', 'false']) includeInactive?: 'true' | 'false';
  /** Only suppliers we owe money to, most overdue first. */
  @IsOptional() @IsIn(['true', 'false']) owed?: 'true' | 'false';
}

export class SupplierPaymentDto {
  /** Client-generated UUIDv7: retrying is a safe no-op. */
  @IsOptional() @IsUUID() id?: string;
  @IsInt() @Min(1) @Max(MAX_MINOR) amountMinor!: number;
  @ApiProperty({ enum: SUPPLIER_PAYMENT_METHODS }) @IsIn(SUPPLIER_PAYMENT_METHODS) method!: SupplierPaymentMethod;
  /** Transfer reference, cheque number… */
  @IsOptional() @IsString() @MaxLength(100) reference?: string;
  @IsOptional() @IsString() @MaxLength(500) note?: string;
  @IsOptional() @IsISO8601() occurredAt?: string;
}

export class SupplierReturnItemDto {
  @IsUUID() productId!: string;
  /** The batch going back (typically expired or damaged). */
  @IsOptional() @IsUUID() batchId?: string;
  @ApiPropertyOptional({ enum: STOCK_CONDITIONS }) @IsOptional() @IsIn(STOCK_CONDITIONS) condition?: StockCondition;
  @IsInt() @Min(1) @Max(10_000_000) quantity!: number;
  @IsOptional() @IsUUID() unitId?: string;
}

export class SupplierReturnDto {
  @IsOptional() @IsUUID() id?: string;
  @IsUUID() locationId!: string;
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(200) @ValidateNested({ each: true }) @Type(() => SupplierReturnItemDto)
  items!: SupplierReturnItemDto[];
  @IsString() @IsNotEmpty() @MaxLength(300) reason!: string;
  /** The credit the supplier agreed to. Omit to credit the stock's cost. 0 = no credit. */
  @IsOptional() @IsInt() @Min(0) @Max(MAX_MINOR) creditMinor?: number;
  @IsOptional() @ValidateNested() @Type(() => ManagerApprovalDto) managerApproval?: ManagerApprovalDto;
}

export class SupplierReturnResultDto {
  id!: string;
  /** Cost of the stock returned. */
  stockValueMinor!: number;
  creditMinor!: number;
  replayed!: boolean;
}
