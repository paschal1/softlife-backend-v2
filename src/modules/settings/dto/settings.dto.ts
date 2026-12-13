import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsEmail,
  IsIn,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
  ValidateIf,
  IsInt,
  Min,
  Max,
} from 'class-validator';
import { PHONE_PATTERN } from '../../../auth/dto/auth.dto';
import { MODULE_KEYS, type ModuleKey } from '../../../common/modules';
import { BUSINESS_TYPES, COSTING_METHODS, SALE_PAYMENT_METHODS, type BusinessType, type CostingMethod, type SalePaymentMethod } from '../../../database/database.types';

// ─── Profile ────────────────────────────────────────────────────────────────────

/** Send only what changes. Nullable fields accept null to clear them. */
export class UpdateProfileDto {
  @ValidateIf((o: UpdateProfileDto) => o.name !== undefined)
  @IsString() @IsNotEmpty() @MaxLength(120)
  name?: string;

  @ApiProperty({ type: String, nullable: true, required: false })
  @IsOptional() @Matches(PHONE_PATTERN, { message: 'phone must be a valid phone number' })
  phone?: string | null;

  @ApiProperty({ type: String, nullable: true, required: false })
  @IsOptional() @IsEmail() @MaxLength(254)
  email?: string | null;

  @ApiProperty({ type: String, nullable: true, required: false })
  @IsOptional() @IsString() @MaxLength(500)
  address?: string | null;

  @ApiPropertyOptional({ enum: BUSINESS_TYPES })
  @ValidateIf((o: UpdateProfileDto) => o.businessType !== undefined)
  @IsIn(BUSINESS_TYPES)
  businessType?: BusinessType;

  /** ISO country code. Sets phone number format; doesn't change currency or timezone by itself. */
  @ValidateIf((o: UpdateProfileDto) => o.countryCode !== undefined)
  @Matches(/^[A-Za-z]{2}$/)
  countryCode?: string;

  /** ISO 4217. Refused once any sale exists. */
  @ValidateIf((o: UpdateProfileDto) => o.currency !== undefined)
  @Matches(/^[A-Za-z]{3}$/)
  currency?: string;

  /** IANA timezone, e.g. Africa/Lagos. */
  @ValidateIf((o: UpdateProfileDto) => o.timezone !== undefined)
  @IsString() @MaxLength(60)
  timezone?: string;

  /** 'en' for now. */
  @ValidateIf((o: UpdateProfileDto) => o.language !== undefined)
  @IsIn(['en'])
  language?: string;
}

export class UploadLogoDto {
  /** PNG or JPEG, base64 (a data: URL is fine), up to 1 MB. Square works best. */
  @IsString() @IsNotEmpty() @MaxLength(1_500_000)
  imageBase64!: string;
}

export class ProfileDto {
  name!: string;
  countryCode!: string;
  currency!: string;
  /** True once sales exist: the currency can no longer change. */
  currencyLocked!: boolean;
  timezone!: string;

  @ApiProperty({ type: String, nullable: true })
  phone!: string | null;

  @ApiProperty({ type: String, nullable: true })
  email!: string | null;

  @ApiProperty({ type: String, nullable: true })
  address!: string | null;

  @ApiProperty({ enum: BUSINESS_TYPES })
  businessType!: BusinessType;

  language!: string;

  /** Signed link, valid 15 minutes. */
  @ApiProperty({ type: String, nullable: true })
  logoUrl!: string | null;
}

// ─── Payment methods & bank accounts ────────────────────────────────────────────

export class UpdatePaymentMethodsDto {
  /** Methods the tills offer. Cash is always included, whatever is sent. */
  @ApiProperty({ enum: SALE_PAYMENT_METHODS, isArray: true })
  @IsArray() @ArrayUnique() @IsIn(SALE_PAYMENT_METHODS, { each: true })
  enabled!: SalePaymentMethod[];
}

export class CreateBankAccountDto {
  /** Pick from the app's bank list; stored as given. */
  @IsString() @IsNotEmpty() @MaxLength(100)
  bankName!: string;

  /** The bank's code (e.g. NIBSS/CBN code), if the app's list provides one. */
  @IsOptional() @IsString() @MaxLength(20)
  bankCode?: string;

  @IsString() @IsNotEmpty() @MaxLength(120)
  accountName!: string;

  @Matches(/^[0-9A-Za-z-]{4,34}$/, { message: 'accountNumber must be 4–34 letters, digits or dashes' })
  accountNumber!: string;

  /** Omit or empty = shown at every branch. */
  @IsOptional() @IsArray() @ArrayUnique() @IsUUID('all', { each: true })
  branchIds?: string[];

  @IsOptional() @IsBoolean()
  isDefault?: boolean;
}

export class UpdateBankAccountDto {
  @ValidateIf((o: UpdateBankAccountDto) => o.accountName !== undefined)
  @IsString() @IsNotEmpty() @MaxLength(120)
  accountName?: string;

  /** Empty array = every branch. */
  @ValidateIf((o: UpdateBankAccountDto) => o.branchIds !== undefined)
  @IsArray() @ArrayUnique() @IsUUID('all', { each: true })
  branchIds?: string[];

  @ValidateIf((o: UpdateBankAccountDto) => o.isDefault !== undefined)
  @IsBoolean()
  isDefault?: boolean;

  /** Deactivated accounts stop showing to customers; past records keep them. */
  @ValidateIf((o: UpdateBankAccountDto) => o.isActive !== undefined)
  @IsBoolean()
  isActive?: boolean;
}

export class BankAccountDto {
  id!: string;
  bankName!: string;

  @ApiProperty({ type: String, nullable: true })
  bankCode!: string | null;

  accountName!: string;
  accountNumber!: string;
  /** True = every branch; otherwise see branchIds. */
  allBranches!: boolean;
  branchIds!: string[];
  isDefault!: boolean;
  isActive!: boolean;
}

// ─── Modules, receipt, required fields ──────────────────────────────────────────

export class UpdateModulesDto {
  @ApiProperty({ enum: MODULE_KEYS, isArray: true, description: 'Modules to have on. Sales, Registers and Audit log are always on.' })
  @IsArray() @ArrayUnique() @IsIn(MODULE_KEYS, { each: true })
  enabled!: ModuleKey[];
}

export class ModulesDto {
  @ApiProperty({ enum: MODULE_KEYS, isArray: true })
  enabled!: ModuleKey[];

  @ApiProperty({ type: [String] })
  alwaysOn!: string[];

  /** Switched off because something they need was off (e.g. credit needs customers). */
  @ApiProperty({ enum: MODULE_KEYS, isArray: true })
  alsoDisabled!: ModuleKey[];

  @ApiProperty({ type: Object, description: 'module -> modules it needs' })
  dependencies!: Record<string, string[]>;
}

/** Send only what changes. */
export class UpdateReceiptDto {
  @IsOptional() @IsBoolean() showLogo?: boolean;
  @IsOptional() @IsBoolean() showBusinessName?: boolean;
  @IsOptional() @IsBoolean() showBranchAddress?: boolean;
  @IsOptional() @IsBoolean() showBranchPhone?: boolean;
  @IsOptional() @IsBoolean() showCashier?: boolean;
  @IsOptional() @IsBoolean() showCustomer?: boolean;
  @IsOptional() @IsBoolean() showOrderType?: boolean;
  @IsOptional() @IsBoolean() showTenderedAndChange?: boolean;
  @IsOptional() @IsBoolean() showTransferReference?: boolean;
  @IsOptional() @IsBoolean() showBankAccount?: boolean;

  /** Up to 3 lines, 200 characters. */
  @IsOptional() @IsString() @MaxLength(200) @Matches(/^[^\n]*(\n[^\n]*){0,2}$/, { message: 'footer can have at most 3 lines' })
  footer?: string;
}

export class ReceiptSettingsDto {
  showLogo!: boolean;
  showBusinessName!: boolean;
  showBranchAddress!: boolean;
  showBranchPhone!: boolean;
  showCashier!: boolean;
  showCustomer!: boolean;
  showOrderType!: boolean;
  showTenderedAndChange!: boolean;
  showTransferReference!: boolean;
  showBankAccount!: boolean;
  footer!: string;
}

/** Send only what changes. */
export class UpdateRequiredFieldsDto {
  @IsOptional() @IsBoolean() customerPhone?: boolean;
  @IsOptional() @IsBoolean() customerAddress?: boolean;
  @IsOptional() @IsBoolean() customerEmail?: boolean;
  @IsOptional() @IsBoolean() customerOnEverySale?: boolean;
  @IsOptional() @IsBoolean() noteOnDiscount?: boolean;
}

export class RequiredFieldsDto {
  customerPhone!: boolean;
  customerAddress!: boolean;
  customerEmail!: boolean;
  customerOnEverySale!: boolean;
  noteOnDiscount!: boolean;
}

// ─── Everything at once ─────────────────────────────────────────────────────────

export class PaymentMethodsDto {
  @ApiProperty({ enum: SALE_PAYMENT_METHODS, isArray: true })
  enabled!: SalePaymentMethod[];

  @ApiProperty({ enum: SALE_PAYMENT_METHODS, isArray: true })
  available!: SalePaymentMethod[];
}

export class SettingsDto {
  profile!: ProfileDto;
  paymentMethods!: PaymentMethodsDto;

  @ApiProperty({ type: [BankAccountDto] })
  bankAccounts!: BankAccountDto[];

  modules!: ModulesDto;
  receipt!: ReceiptSettingsDto;
  requiredFields!: RequiredFieldsDto;
}


// ─── Inventory ──────────────────────────────────────────────────────────────────

export class InventorySettingsDto {
  @ApiProperty({ enum: COSTING_METHODS, description: 'weighted_average (default), fifo, or lifo (not accepted under IFRS)' })
  costingMethod!: CostingMethod;

  /** True once sales exist: the costing method can no longer change. */
  costingMethodLocked!: boolean;

  /** Warn this many days before a batch expires, unless the item sets its own. */
  defaultExpiryWarningDays!: number;
}

export class UpdateInventorySettingsDto {
  @ApiPropertyOptional({ enum: COSTING_METHODS })
  @IsOptional() @IsIn(COSTING_METHODS)
  costingMethod?: CostingMethod;

  @IsOptional() @IsInt() @Min(1) @Max(730)
  defaultExpiryWarningDays?: number;
}
