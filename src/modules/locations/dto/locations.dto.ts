import { ApiProperty } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsBoolean, IsInt, IsNotEmpty, IsOptional, IsString, Matches, Max, MaxLength, Min, ValidateIf, ValidateNested } from 'class-validator';
import { PHONE_PATTERN } from '../../../auth/dto/auth.dto';

export class CreateLocationDto {
  @IsString() @IsNotEmpty() @MaxLength(120)
  name!: string;

  @IsOptional() @IsString() @MaxLength(500)
  address?: string;

  @IsOptional() @Matches(PHONE_PATTERN, { message: 'phone must be a valid phone number' })
  phone?: string;
}

export class LocationDto {
  id!: string;
  name!: string;

  @ApiProperty({ type: String, nullable: true })
  address!: string | null;

  @ApiProperty({ type: String, nullable: true })
  phone!: string | null;

  isActive!: boolean;
  /** Minutes after closing before "till still open" alerts start. */
  lateCloseBufferMinutes!: number;
  createdAt!: Date;
}

/** Send only what changes. */
export class UpdateLocationDto {
  @ValidateIf((o: UpdateLocationDto) => o.name !== undefined)
  @IsString() @IsNotEmpty() @MaxLength(120)
  name?: string;

  @ApiProperty({ type: String, nullable: true, required: false })
  @IsOptional() @IsString() @MaxLength(500)
  address?: string | null;

  @ApiProperty({ type: String, nullable: true, required: false })
  @IsOptional() @Matches(PHONE_PATTERN, { message: 'phone must be a valid phone number' })
  phone?: string | null;

  /** Deactivating needs every till at the branch closed, and at least one other active branch. */
  @ValidateIf((o: UpdateLocationDto) => o.isActive !== undefined)
  @IsBoolean()
  isActive?: boolean;

  @ValidateIf((o: UpdateLocationDto) => o.lateCloseBufferMinutes !== undefined)
  @IsInt() @Min(0) @Max(720)
  lateCloseBufferMinutes?: number;
}

export class DayHoursDto {
  /** 0 = Sunday … 6 = Saturday */
  @IsInt() @Min(0) @Max(6)
  weekday!: number;

  /** 24-hour HH:MM */
  @Matches(/^([01]\d|2[0-3]):[0-5]\d$/, { message: 'opensAt must be HH:MM' })
  opensAt!: string;

  /** 24-hour HH:MM. Earlier than opensAt means closing after midnight. */
  @Matches(/^([01]\d|2[0-3]):[0-5]\d$/, { message: 'closesAt must be HH:MM' })
  closesAt!: string;
}

export class SetHoursDto {
  /** The whole week. Days left out are closed. */
  @IsArray() @ArrayMaxSize(7)
  @ValidateNested({ each: true }) @Type(() => DayHoursDto)
  days!: DayHoursDto[];
}

export class LocationHoursDto {
  locationId!: string;
  lateCloseBufferMinutes!: number;

  /** Open days only, Sunday first. */
  @ApiProperty({ type: [DayHoursDto] })
  days!: DayHoursDto[];
}
