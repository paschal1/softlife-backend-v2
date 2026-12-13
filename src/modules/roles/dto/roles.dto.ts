import { ApiProperty } from '@nestjs/swagger';
import { ArrayUnique, IsArray, IsBoolean, IsIn, IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';
import { ALL_PERMISSIONS, type Permission } from '../../../common/permissions';

export class CreateRoleDto {
  /** e.g. "Store keeper", "Pharmacist", "Accountant". */
  @IsString() @IsNotEmpty() @MaxLength(60)
  name!: string;

  /** Only permissions your own role has. */
  @ApiProperty({ enum: ALL_PERMISSIONS, isArray: true })
  @IsArray() @ArrayUnique() @IsIn(ALL_PERMISSIONS, { each: true })
  permissions!: Permission[];
}

/** Send only what changes. The Owner role can't be changed; built-in roles keep their names. */
export class UpdateRoleDto {
  @IsOptional() @IsString() @IsNotEmpty() @MaxLength(60)
  name?: string;

  @ApiProperty({ enum: ALL_PERMISSIONS, isArray: true, required: false })
  @IsOptional() @IsArray() @ArrayUnique() @IsIn(ALL_PERMISSIONS, { each: true })
  permissions?: Permission[];

  /** Custom roles only, and only when nobody active has the role. */
  @IsOptional() @IsBoolean()
  isActive?: boolean;
}

export class RoleDto {
  id!: string;
  name!: string;

  @ApiProperty({ enum: ['owner', 'manager', 'cashier', 'driver', 'custom'] })
  kind!: string;

  @ApiProperty({ enum: ALL_PERMISSIONS, isArray: true })
  permissions!: Permission[];

  isActive!: boolean;
  /** Active staff with this role. */
  staffCount!: number;
  /** False for the Owner role. */
  editable!: boolean;
}

export class PermissionInfoDto {
  @ApiProperty({ enum: ALL_PERMISSIONS })
  key!: Permission;
  /** For grouping the grid, e.g. "Sales & tills". */
  group!: string;
  label!: string;
}
