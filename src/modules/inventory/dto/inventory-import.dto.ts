import { ApiProperty } from '@nestjs/swagger';
import { IsBoolean, IsNotEmpty, IsOptional, IsString, IsUUID, MaxLength } from 'class-validator';

export class ImportFileDto {
  /** The CSV file's text (Excel: Save As → CSV UTF-8). Up to 5,000 rows and about 1.9 MB. */
  @IsString() @IsNotEmpty() @MaxLength(1_900_000)
  csv!: string;

  /** true = check every row and show what would happen, saving nothing. */
  @IsOptional() @IsBoolean()
  dryRun?: boolean;
}

export class ImportOpeningStockDto extends ImportFileDto {
  /** Branch for every row (otherwise each row names its branch). */
  @IsOptional() @IsUUID()
  locationId?: string;

  /** Client-generated UUIDv7: confirming twice is a safe no-op. */
  @IsOptional() @IsUUID()
  id?: string;
}

export class ImportRowDto {
  /** The spreadsheet row number (the header is row 1). */
  row!: number;

  @ApiProperty({ enum: ['ok', 'warning', 'error'] })
  status!: 'ok' | 'warning' | 'error';

  @ApiProperty({ enum: ['create', 'update', 'add_stock', 'skip'] })
  action!: 'create' | 'update' | 'add_stock' | 'skip';

  label!: string;

  @ApiProperty({ type: [String] })
  messages!: string[];
}

export class ImportSummaryDto {
  ready!: number;
  warnings!: number;
  errors!: number;
  created!: number;
  updated!: number;
}

export class ImportResultDto {
  /** True only when the file was confirmed (dryRun false) and had no errors. */
  applied!: boolean;
  summary!: ImportSummaryDto;

  @ApiProperty({ type: [ImportRowDto] })
  rows!: ImportRowDto[];
}
