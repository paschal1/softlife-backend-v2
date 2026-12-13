import { IsEmail, IsNotEmpty, IsOptional, IsString, IsUUID, Matches, MaxLength, MinLength } from 'class-validator';

export const PIN_PATTERN = /^\d{4,6}$/;
export const PHONE_PATTERN = /^\+?[\d\s-]{10,17}$/;

export class SignupDto {
  @IsString() @IsNotEmpty() @MaxLength(120)
  businessName!: string;

  @IsString() @IsNotEmpty() @MaxLength(120)
  fullName!: string;

  @IsOptional() @IsEmail() @MaxLength(254)
  email?: string;

  @IsOptional() @Matches(PHONE_PATTERN, { message: 'phone must be a valid phone number' })
  phone?: string;

  @IsString() @MinLength(8) @MaxLength(128)
  password!: string;

  @IsOptional() @IsString() @IsNotEmpty() @MaxLength(120)
  locationName?: string;

  /** Where the business is (ISO code, e.g. NG, GH, KE). Sets the currency, timezone and phone format. Defaults to the server's DEFAULT_COUNTRY. */
  @IsOptional() @Matches(/^[A-Za-z]{2}$/, { message: 'countryCode must be a 2-letter country code like NG' })
  countryCode?: string;

  /** ISO 4217, e.g. NGN. Only needed where the country has no default. */
  @IsOptional() @Matches(/^[A-Za-z]{3}$/, { message: 'currency must be a 3-letter code like NGN' })
  currency?: string;

  /** IANA timezone, e.g. Africa/Lagos. Only needed where the country has no default. */
  @IsOptional() @IsString() @MaxLength(60)
  timezone?: string;
}

export class LoginDto {
  /** Email address or phone number. */
  @IsString() @IsNotEmpty() @MaxLength(254)
  identifier!: string;

  @IsString() @IsNotEmpty() @MaxLength(128)
  password!: string;

  /** For phone numbers typed without a country code: the app's country (ISO code). Defaults to the server's DEFAULT_COUNTRY. */
  @IsOptional() @Matches(/^[A-Za-z]{2}$/, { message: 'countryCode must be a 2-letter country code like NG' })
  countryCode?: string;
}

export class RefreshDto {
  @IsString() @IsNotEmpty() @MaxLength(200)
  refreshToken!: string;
}

export class PinLoginDto {
  @IsUUID()
  userId!: string;

  @Matches(PIN_PATTERN, { message: 'pin must be 4 to 6 digits' })
  pin!: string;
}

export class ChangePasswordDto {
  @IsString() @IsNotEmpty() @MaxLength(128)
  currentPassword!: string;

  @IsString() @MinLength(8) @MaxLength(128)
  newPassword!: string;
}

export class ChangePinDto {
  /** Required when a PIN is already set. */
  @IsOptional() @Matches(PIN_PATTERN, { message: 'currentPin must be 4 to 6 digits' })
  currentPin?: string;

  @Matches(PIN_PATTERN, { message: 'newPin must be 4 to 6 digits' })
  newPin!: string;
}
