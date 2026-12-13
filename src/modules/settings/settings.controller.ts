import { Body, Controller, Delete, Get, Param, ParseUUIDPipe, Patch, Post, Put } from '@nestjs/common';
import { ApiBearerAuth, ApiCreatedResponse, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { AuthContext } from '../../auth/auth.types';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../auth/decorators/require-permission.decorator';
import { SALE_PAYMENT_METHODS, type SalePaymentMethod } from '../../database/database.types';
import {
  BankAccountDto,
  CreateBankAccountDto,
  ModulesDto,
  ProfileDto,
  ReceiptSettingsDto,
  RequiredFieldsDto,
  SettingsDto,
  UpdateBankAccountDto,
  UpdateModulesDto,
  UpdatePaymentMethodsDto,
  UpdateProfileDto,
  UpdateReceiptDto,
  UpdateRequiredFieldsDto,
  UploadLogoDto,
  InventorySettingsDto,
  UpdateInventorySettingsDto,
} from './dto/settings.dto';
import { SettingsService } from './settings.service';
import { TaxesService } from './taxes.service';
import { CreateTaxDto, TaxDto, UpdateTaxDto } from './dto/taxes.dto';

/**
 * Organization Settings (see the design brief). Owners and managers can view; only owners
 * change anything (until Roles & Permissions arrive). Every change is audited.
 */
@ApiTags('Organization settings')
@ApiBearerAuth()
@RequirePermission('settings.view')
@Controller('settings')
export class SettingsController {
  constructor(
    private readonly settings: SettingsService,
    private readonly taxes: TaxesService,
  ) {}

  @Get()
  @ApiOperation({ summary: 'All settings in one call', description: 'Profile, payment methods, bank accounts, modules, receipt and required fields.' })
  @ApiOkResponse({ type: SettingsDto })
  all(): Promise<SettingsDto> {
    return this.settings.all();
  }

  @Patch('profile')
  @RequirePermission('settings.manage')
  @ApiOperation({ summary: 'Business profile', description: 'Send only what changes. The currency is locked once any sale exists.' })
  @ApiOkResponse({ type: ProfileDto })
  profile(@CurrentUser() auth: AuthContext, @Body() dto: UpdateProfileDto): Promise<ProfileDto> {
    return this.settings.updateProfile(auth, dto);
  }

  @Put('profile/logo')
  @RequirePermission('settings.manage')
  @ApiOperation({ summary: 'Upload the business logo', description: 'PNG or JPEG, up to 1 MB. Shown on receipts when enabled.' })
  @ApiOkResponse({ type: ProfileDto })
  uploadLogo(@CurrentUser() auth: AuthContext, @Body() dto: UploadLogoDto): Promise<ProfileDto> {
    return this.settings.uploadLogo(auth, dto.imageBase64);
  }

  @Delete('profile/logo')
  @RequirePermission('settings.manage')
  @ApiOperation({ summary: 'Remove the business logo' })
  @ApiOkResponse({ type: ProfileDto })
  removeLogo(@CurrentUser() auth: AuthContext): Promise<ProfileDto> {
    return this.settings.removeLogo(auth);
  }

  @Put('payment-methods')
  @RequirePermission('settings.manage')
  @ApiOperation({ summary: 'Payment methods the tills offer', description: 'Cash is always on. Turning a method off removes its button from every till.' })
  @ApiOkResponse({ schema: { type: 'array', items: { type: 'string', enum: [...SALE_PAYMENT_METHODS] } } })
  paymentMethods(@CurrentUser() auth: AuthContext, @Body() dto: UpdatePaymentMethodsDto): Promise<SalePaymentMethod[]> {
    return this.settings.updatePaymentMethods(auth, dto);
  }

  @Get('bank-accounts')
  @ApiOperation({ summary: 'Bank accounts customers pay into' })
  @ApiOkResponse({ type: [BankAccountDto] })
  bankAccounts(): Promise<BankAccountDto[]> {
    return this.settings.listBankAccounts();
  }

  @Post('bank-accounts')
  @RequirePermission('settings.manage')
  @ApiOperation({ summary: 'Add a bank account', description: 'Shown on the Payment screen and on receipts with money still due. Leave branchIds empty for every branch.' })
  @ApiCreatedResponse({ type: BankAccountDto })
  addBankAccount(@CurrentUser() auth: AuthContext, @Body() dto: CreateBankAccountDto): Promise<BankAccountDto> {
    return this.settings.createBankAccount(auth, dto);
  }

  @Patch('bank-accounts/:id')
  @RequirePermission('settings.manage')
  @ApiOperation({ summary: 'Edit, set default, or deactivate a bank account' })
  @ApiOkResponse({ type: BankAccountDto })
  updateBankAccount(@CurrentUser() auth: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateBankAccountDto): Promise<BankAccountDto> {
    return this.settings.updateBankAccount(auth, id, dto);
  }

  @Put('modules')
  @RequirePermission('settings.manage')
  @ApiOperation({
    summary: 'Switch modules on or off',
    description: 'Send the modules to have on. Anything that needs a module you switch off goes off too (credit needs customers), listed in alsoDisabled. Nothing is deleted.',
  })
  @ApiOkResponse({ type: ModulesDto })
  modules(@CurrentUser() auth: AuthContext, @Body() dto: UpdateModulesDto): Promise<ModulesDto> {
    return this.settings.updateModules(auth, dto);
  }

  @Patch('receipt')
  @RequirePermission('settings.manage')
  @ApiOperation({ summary: 'What receipts show', description: 'Send only what changes. Preview with GET /sales/:id/receipt.' })
  @ApiOkResponse({ type: ReceiptSettingsDto })
  receipt(@CurrentUser() auth: AuthContext, @Body() dto: UpdateReceiptDto): Promise<ReceiptSettingsDto> {
    return this.settings.updateReceipt(auth, dto);
  }

  @Patch('required-fields')
  @RequirePermission('settings.manage')
  @ApiOperation({ summary: 'What staff must fill in', description: 'Customer details, a customer on every sale, a note on every discount.' })
  @ApiOkResponse({ type: RequiredFieldsDto })
  requiredFields(@CurrentUser() auth: AuthContext, @Body() dto: UpdateRequiredFieldsDto): Promise<RequiredFieldsDto> {
    return this.settings.updateRequiredFields(auth, dto);
  }

  @Get('inventory')
  @ApiOperation({ summary: 'Inventory settings', description: 'Costing method and the default expiry warning window.' })
  @ApiOkResponse({ type: InventorySettingsDto })
  inventory(): Promise<InventorySettingsDto> {
    return this.settings.inventory();
  }

  @Patch('inventory')
  @RequirePermission('settings.manage')
  @ApiOperation({
    summary: 'Change inventory settings',
    description: 'The costing method (weighted average, FIFO, LIFO) is locked once the first sale is recorded. LIFO is not accepted for financial statements under IFRS.',
  })
  @ApiOkResponse({ type: InventorySettingsDto })
  updateInventory(@CurrentUser() auth: AuthContext, @Body() dto: UpdateInventorySettingsDto): Promise<InventorySettingsDto> {
    return this.settings.updateInventory(auth, dto);
  }

  @Get('taxes')
  @ApiOperation({ summary: 'Taxes', description: 'Each with a worked example of what the customer pays.' })
  @ApiOkResponse({ type: [TaxDto] })
  listTaxes(): Promise<TaxDto[]> {
    return this.taxes.list();
  }

  @Post('taxes')
  @RequirePermission('settings.manage')
  @ApiOperation({
    summary: 'Add a tax',
    description: 'Percentage (rateBps: 750 = 7.5%) or fixed per unit; included in prices or added at checkout; for all products, some categories, or chosen products.',
  })
  @ApiCreatedResponse({ type: TaxDto })
  addTax(@CurrentUser() auth: AuthContext, @Body() dto: CreateTaxDto): Promise<TaxDto> {
    return this.taxes.create(auth, dto);
  }

  @Patch('taxes/:id')
  @RequirePermission('settings.manage')
  @ApiOperation({ summary: 'Change or deactivate a tax', description: 'Past sales keep exactly what they were charged.' })
  @ApiOkResponse({ type: TaxDto })
  updateTax(@CurrentUser() auth: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateTaxDto): Promise<TaxDto> {
    return this.taxes.update(auth, id, dto);
  }
}
