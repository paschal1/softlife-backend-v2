import { ApiProperty } from '@nestjs/swagger';
import { IsOptional, IsUUID, Matches } from 'class-validator';

export class DailySummaryQueryDto {
  /** Business-local day, YYYY-MM-DD. Defaults to today in the business's timezone. */
  @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'date must be YYYY-MM-DD' })
  date?: string;

  /** One branch. Omit for the whole business. (Debt and wallet figures are always business-wide.) */
  @IsOptional() @IsUUID()
  locationId?: string;
}

class SalesSummaryDto {
  count!: number;
  totalMinor!: number;
  voidedCount!: number;
  /** Tax charged on completed sales (added and included). */
  taxMinor!: number;

  /** Cost of goods sold. Null for roles that may not see costs, or before costing began. */
  @ApiProperty({ type: Number, nullable: true })
  costMinor!: number | null;

  /** Sales excluding tax, minus cost. Same visibility as costMinor. */
  @ApiProperty({ type: Number, nullable: true })
  grossProfitMinor!: number | null;
  /** e.g. { cash: 1000000, transfer: 845000 } */
  @ApiProperty({ type: Object })
  byMethod!: Record<string, number>;
}

class TopProductDto {
  productId!: string;
  name!: string;
  quantity!: number;
  revenueMinor!: number;
}

class OpenRegisterDto {
  registerName!: string;
  staffName!: string;
  openedAt!: Date;
}

class RegistersSummaryDto {
  flaggedClosings!: number;
  netVarianceMinor!: number;
  @ApiProperty({ type: [OpenRegisterDto] })
  stillOpen!: OpenRegisterDto[];
}

class DebtSummaryDto {
  newCreditMinor!: number;
  repaidMinor!: number;
  outstandingMinor!: number;
  over90DaysMinor!: number;
}

class LowItemDto {
  name!: string;
  quantity!: number;
}

class StockSummaryDto {
  lowCount!: number;
  @ApiProperty({ type: [LowItemDto] })
  lowItems!: LowItemDto[];

  /** Batches with stock inside their expiry warning window. */
  expiringBatches!: number;

  /** Batches past expiry still holding stock. */
  expiredBatches!: number;
}

class DeliveriesSummaryDto {
  delivered!: number;
  pending!: number;
  failed!: number;
  cashWithDriversMinor!: number;
}

class WalletsSummaryDto {
  toppedUpMinor!: number;
}

export class DailySummaryDto {
  date!: string;
  sales!: SalesSummaryDto;
  @ApiProperty({ type: [TopProductDto] })
  topProducts!: TopProductDto[];
  registers!: RegistersSummaryDto;
  debt!: DebtSummaryDto;
  wallets!: WalletsSummaryDto;
  stock!: StockSummaryDto;
  deliveries!: DeliveriesSummaryDto;
}
