import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { ArrayUnique, IsArray, IsBoolean, IsEmail, IsIn, IsNotEmpty, IsOptional, IsString, IsUUID, Matches, MaxLength, MinLength, ValidateIf } from 'class-validator';
import { PHONE_PATTERN, PIN_PATTERN } from '../../../auth/dto/auth.dto';
import { ROLES, type Role } from '../../../database/database.types';

export class CreateUserDto {
  @IsString() @IsNotEmpty() @MaxLength(120)
  fullName!: string;

  /** The role to give (from GET /roles). Takes precedence over `role`. */
  @IsOptional() @IsUUID()
  roleId?: string;

  /** Or a built-in role by type. One of roleId or role is required. */
  @ApiPropertyOptional({ enum: ROLES })
  @ValidateIf((o: CreateUserDto) => !o.roleId)
  @IsIn(ROLES)
  role?: (typeof ROLES)[number];

  @IsOptional() @IsEmail() @MaxLength(254)
  email?: string;

  @IsOptional() @Matches(PHONE_PATTERN, { message: 'phone must be a valid phone number' })
  phone?: string;

  /** Only for staff who need the back office. Till-only staff just get a PIN. */
  @IsOptional() @IsString() @MinLength(8) @MaxLength(128)
  password?: string;

  @IsOptional() @Matches(PIN_PATTERN, { message: 'pin must be 4 to 6 digits' })
  pin?: string;

  @IsOptional() @IsUUID()
  defaultLocationId?: string;

  /** Branches they may work at. Omit or empty = every branch. */
  @IsOptional() @IsArray() @ArrayUnique() @IsUUID('all', { each: true })
  branchIds?: string[];
}

/** Send only what changes. */
export class UpdateUserDto {
  @IsOptional() @IsString() @IsNotEmpty() @MaxLength(120)
  fullName?: string;

  @IsOptional() @IsUUID()
  roleId?: string;

  /** Deactivated staff are signed out within 30 seconds and can't sign in; their history stays. */
  @IsOptional() @IsBoolean()
  isActive?: boolean;

  @ApiProperty({ type: String, nullable: true, required: false })
  @IsOptional() @IsUUID()
  defaultLocationId?: string | null;

  /** Empty = every branch. */
  @IsOptional() @IsArray() @ArrayUnique() @IsUUID('all', { each: true })
  branchIds?: string[];
}

export class SetPinDto {
  @Matches(PIN_PATTERN, { message: 'pin must be 4 to 6 digits' })
  pin!: string;
}

export class UserDto {
  id!: string;
  fullName!: string;

  @ApiProperty({ type: String, nullable: true })
  email!: string | null;

  @ApiProperty({ type: String, nullable: true })
  phone!: string | null;

  /** The role's type: owner, manager, cashier, driver or custom. */
  @ApiProperty({ enum: [...ROLES, 'custom'] })
  role!: Role;

  roleId!: string;
  roleName!: string;

  @ApiProperty({ type: String, nullable: true })
  defaultLocationId!: string | null;

  /** Empty = every branch. */
  @ApiProperty({ type: [String] })
  branchIds!: string[];

  isActive!: boolean;
  /** Can sign in to the back office. */
  hasPassword!: boolean;
  /** Can clock in at a till. */
  hasPin!: boolean;
  createdAt!: Date;
}
