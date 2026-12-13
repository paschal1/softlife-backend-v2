import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Transaction, type Updateable } from 'kysely';
import type { AuthContext } from '../../auth/auth.types';
import { PG_CHECK_VIOLATION, PG_FOREIGN_KEY_VIOLATION, PG_UNIQUE_VIOLATION, pgErrorCode } from '../../common/db/pg-errors';
import { uuidv7 } from '../../common/ids/uuidv7';
import { MODULE_DEPENDENCIES, resolveModules } from '../../common/modules';
import { isKnownCurrency } from '../../common/money';
import { callingCode, normalizePhone } from '../../common/phone';
import { isValidTimezone } from '../../common/regions';
import { SALE_PAYMENT_METHODS, type DB, type OrganizationsTable, type SalePaymentMethod } from '../../database/database.types';
import { TenantDatabase } from '../../database/tenant-database.service';
import { EventPublisher } from '../../events/event-publisher.service';
import { EventTypes } from '../../events/event-types';
import { StorageService } from '../../storage/storage.service';
import type {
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
  InventorySettingsDto,
  UpdateInventorySettingsDto,
} from './dto/settings.dto';
import { OrgPolicies } from './org-policies.service';
import { receiptSettings, requiredFields } from './policies';

type Trx = Transaction<DB>;

const ALWAYS_ON = ['sales', 'registers', 'audit'];
const JSON_COLUMNS = new Set(['receipt_settings', 'required_fields']);
const MAX_LOGO_BYTES = 1024 * 1024;

@Injectable()
export class SettingsService {
  constructor(
    private readonly tenantDb: TenantDatabase,
    private readonly events: EventPublisher,
    private readonly storage: StorageService,
    private readonly policies: OrgPolicies,
  ) {}

  /** Everything the settings screens need, in one call. */
  async all(): Promise<SettingsDto> {
    return this.tenantDb.transaction(async (trx) => {
      const org = await this.org(trx);
      return {
        profile: await this.profileOf(trx, org),
        paymentMethods: { enabled: org.enabled_payment_methods, available: [...SALE_PAYMENT_METHODS] },
        bankAccounts: await this.bankAccounts(trx),
        modules: modulesDto(org.enabled_modules, []),
        receipt: receiptSettings(org.receipt_settings),
        requiredFields: requiredFields(org.required_fields),
      };
    });
  }

  // ─── Profile ───────────────────────────────────────────────────────────────────

  async updateProfile(auth: AuthContext, dto: UpdateProfileDto): Promise<ProfileDto> {
    return this.change(auth, 'profile', async (trx, org) => {
      const next: Updateable<OrganizationsTable> = {};
      if (dto.name !== undefined) next.name = dto.name.trim();
      if (dto.email !== undefined) next.email = dto.email?.trim().toLowerCase() || null;
      if (dto.address !== undefined) next.address = dto.address?.trim() || null;
      if (dto.businessType !== undefined) next.business_type = dto.businessType;
      if (dto.language !== undefined) next.language = dto.language;
      if (dto.countryCode !== undefined) {
        const country = dto.countryCode.toUpperCase();
        if (!callingCode(country)) throw new BadRequestException(`Unknown country code "${dto.countryCode}"`);
        next.country_code = country;
      }
      if (dto.phone !== undefined) {
        next.phone = dto.phone === null ? null : normalizePhone(dto.phone, next.country_code ?? org.country_code);
        if (dto.phone !== null && !next.phone) throw new BadRequestException('That phone number is not valid');
      }
      if (dto.timezone !== undefined) {
        if (!isValidTimezone(dto.timezone)) throw new BadRequestException(`Unknown timezone "${dto.timezone}"`);
        next.timezone = dto.timezone;
      }
      if (dto.currency !== undefined) {
        const currency = dto.currency.toUpperCase();
        if (!isKnownCurrency(currency)) throw new BadRequestException(`Unknown currency "${currency}"`);
        if (currency !== org.currency && (await this.hasSales(trx))) {
          throw new ConflictException("The currency can't change after sales have been recorded in it");
        }
        next.currency = currency;
      }
      return next;
    }).then(() => this.tenantDb.transaction(async (trx) => this.profileOf(trx, await this.org(trx))));
  }

  async uploadLogo(auth: AuthContext, imageBase64: string): Promise<ProfileDto> {
    const bytes = Buffer.from(imageBase64.replace(/^data:image\/(png|jpeg|jpg);base64,/, ''), 'base64');
    if (bytes.length > MAX_LOGO_BYTES) throw new BadRequestException('The logo is too large (max 1 MB)');
    const ext = bytes[0] === 0x89 && bytes[1] === 0x50 ? 'png' : bytes[0] === 0xff && bytes[1] === 0xd8 ? 'jpg' : null;
    if (!ext) throw new BadRequestException('The logo must be a PNG or JPEG image');

    // A new key per upload, so no one sees a cached old logo.
    const key = StorageService.keyFor(auth.organizationId, 'branding', `logo-${uuidv7()}.${ext}`);
    await this.storage.put(key, bytes, ext === 'png' ? 'image/png' : 'image/jpeg');
    let previous: string | null = null;
    await this.change(auth, 'profile', async (_trx, org) => {
      previous = org.logo_key;
      return { logo_key: key };
    });
    if (previous) await this.storage.delete(previous).catch(() => undefined);
    return this.tenantDb.transaction(async (trx) => this.profileOf(trx, await this.org(trx)));
  }

  async removeLogo(auth: AuthContext): Promise<ProfileDto> {
    let previous: string | null = null;
    await this.change(auth, 'profile', async (_trx, org) => {
      previous = org.logo_key;
      return { logo_key: null };
    });
    if (previous) await this.storage.delete(previous).catch(() => undefined);
    return this.tenantDb.transaction(async (trx) => this.profileOf(trx, await this.org(trx)));
  }

  // ─── Payment methods & bank accounts ───────────────────────────────────────────

  async updatePaymentMethods(auth: AuthContext, dto: UpdatePaymentMethodsDto): Promise<SalePaymentMethod[]> {
    const enabled = SALE_PAYMENT_METHODS.filter((m) => m === 'cash' || dto.enabled.includes(m));
    await this.change(auth, 'payment_methods', async () => ({ enabled_payment_methods: enabled }));
    return enabled;
  }

  async bankAccounts(trx: Trx): Promise<BankAccountDto[]> {
    const [accounts, branches] = await Promise.all([
      trx.selectFrom('bank_accounts').selectAll().orderBy('is_active', 'desc').orderBy('is_default', 'desc').orderBy('created_at').execute(),
      trx.selectFrom('bank_account_branches').select(['bank_account_id', 'location_id']).execute(),
    ]);
    return accounts.map((a) => ({
      id: a.id,
      bankName: a.bank_name,
      bankCode: a.bank_code,
      accountName: a.account_name,
      accountNumber: a.account_number,
      allBranches: a.all_branches,
      branchIds: branches.filter((b) => b.bank_account_id === a.id).map((b) => b.location_id),
      isDefault: a.is_default,
      isActive: a.is_active,
    }));
  }

  async listBankAccounts(): Promise<BankAccountDto[]> {
    return this.tenantDb.transaction((trx) => this.bankAccounts(trx));
  }

  async createBankAccount(auth: AuthContext, dto: CreateBankAccountDto): Promise<BankAccountDto> {
    return this.friendly(() =>
      this.tenantDb.transaction(async (trx) => {
        const id = uuidv7();
        if (dto.isDefault) await trx.updateTable('bank_accounts').set({ is_default: false }).where('is_default', '=', true).execute();
        const branchIds = dto.branchIds ?? [];
        await trx
          .insertInto('bank_accounts')
          .values({
            id,
            organization_id: auth.organizationId,
            bank_name: dto.bankName.trim(),
            bank_code: dto.bankCode?.trim() || null,
            account_name: dto.accountName.trim(),
            account_number: dto.accountNumber.trim(),
            all_branches: branchIds.length === 0,
            is_default: dto.isDefault ?? false,
          })
          .execute();
        await this.setBranches(trx, auth.organizationId, id, branchIds);
        const account = (await this.bankAccounts(trx)).find((a) => a.id === id)!;
        await this.events.record(trx, {
          type: EventTypes.BankAccountCreated,
          aggregateType: 'bank_account',
          aggregateId: id,
          payload: { after: { bankName: account.bankName, accountName: account.accountName, accountNumber: account.accountNumber, branchIds } },
        });
        return account;
      }),
    );
  }

  async updateBankAccount(auth: AuthContext, id: string, dto: UpdateBankAccountDto): Promise<BankAccountDto> {
    return this.friendly(() =>
      this.tenantDb.transaction(async (trx) => {
        const before = (await this.bankAccounts(trx)).find((a) => a.id === id);
        if (!before) throw new NotFoundException('Bank account not found');

        if (dto.isDefault) await trx.updateTable('bank_accounts').set({ is_default: false }).where('is_default', '=', true).where('id', '<>', id).execute();
        await trx
          .updateTable('bank_accounts')
          .set({
            ...(dto.accountName !== undefined ? { account_name: dto.accountName.trim() } : {}),
            ...(dto.isDefault !== undefined ? { is_default: dto.isDefault } : {}),
            ...(dto.isActive !== undefined ? { is_active: dto.isActive, ...(dto.isActive ? {} : { is_default: false }) } : {}),
            ...(dto.branchIds !== undefined ? { all_branches: dto.branchIds.length === 0 } : {}),
          })
          .where('id', '=', id)
          .execute();
        if (dto.branchIds !== undefined) await this.setBranches(trx, auth.organizationId, id, dto.branchIds);

        const after = (await this.bankAccounts(trx)).find((a) => a.id === id)!;
        await this.events.record(trx, {
          type: EventTypes.BankAccountUpdated,
          aggregateType: 'bank_account',
          aggregateId: id,
          payload: { before: { ...before }, after: { ...after } },
        });
        return after;
      }),
    );
  }

  // ─── Modules, receipt, required fields ─────────────────────────────────────────

  async updateModules(auth: AuthContext, dto: UpdateModulesDto): Promise<ModulesDto> {
    const resolved = resolveModules(dto.enabled);
    await this.change(auth, 'modules', async () => ({ enabled_modules: resolved.enabled }));
    return modulesDto(resolved.enabled, resolved.alsoDisabled);
  }

  async updateReceipt(auth: AuthContext, dto: UpdateReceiptDto): Promise<ReceiptSettingsDto> {
    let result!: ReceiptSettingsDto;
    await this.change(auth, 'receipt', async (_trx, org) => {
      result = receiptSettings({ ...receiptSettings(org.receipt_settings), ...stripUndefined(dto) });
      return { receipt_settings: JSON.stringify(result) };
    });
    return result;
  }

  async inventory(): Promise<InventorySettingsDto> {
    return this.tenantDb.transaction(async (trx) => {
      const org = await this.org(trx);
      return { costingMethod: org.costing_method, costingMethodLocked: await this.hasSales(trx), defaultExpiryWarningDays: org.default_expiry_warning_days };
    });
  }

  async updateInventory(auth: AuthContext, dto: UpdateInventorySettingsDto): Promise<InventorySettingsDto> {
    await this.change(auth, 'inventory', async (trx, org) => {
      if (dto.costingMethod !== undefined && dto.costingMethod !== org.costing_method && (await this.hasSales(trx))) {
        throw new ConflictException("The costing method can't change after sales have been recorded");
      }
      return {
        ...(dto.costingMethod !== undefined ? { costing_method: dto.costingMethod } : {}),
        ...(dto.defaultExpiryWarningDays !== undefined ? { default_expiry_warning_days: dto.defaultExpiryWarningDays } : {}),
      };
    });
    return this.inventory();
  }

  async updateRequiredFields(auth: AuthContext, dto: UpdateRequiredFieldsDto): Promise<RequiredFieldsDto> {
    let result!: RequiredFieldsDto;
    await this.change(auth, 'required_fields', async (_trx, org) => {
      result = requiredFields({ ...requiredFields(org.required_fields), ...stripUndefined(dto) });
      return { required_fields: JSON.stringify(result) };
    });
    return result;
  }

  // ─── Internals ─────────────────────────────────────────────────────────────────

  /**
   * Applies an organization change inside one transaction and records it in the audit log
   * with the fields that actually changed, before and after. Refreshes the policy cache.
   */
  private async change(
    auth: AuthContext,
    section: string,
    build: (trx: Trx, org: Awaited<ReturnType<SettingsService['org']>>) => Promise<Updateable<OrganizationsTable>>,
  ): Promise<void> {
    try {
      await this.tenantDb.transaction(async (trx) => {
        const org = await this.org(trx);
        const next = await build(trx, org);
        const before: Record<string, unknown> = {};
        const after: Record<string, unknown> = {};
        for (const [column, value] of Object.entries(next)) {
          const old = (org as Record<string, unknown>)[column];
          const comparableNew = JSON_COLUMNS.has(column) && typeof value === 'string' ? JSON.parse(value) : value;
          if (JSON.stringify(old) === JSON.stringify(comparableNew)) continue;
          before[column] = old ?? null;
          after[column] = comparableNew ?? null;
        }
        if (Object.keys(after).length === 0) return;
        await trx.updateTable('organizations').set(next).execute();
        await this.events.record(trx, {
          type: EventTypes.OrganizationSettingsUpdated,
          aggregateType: 'organization',
          aggregateId: auth.organizationId,
          payload: { section, before, after },
        });
      });
    } catch (err) {
      if (pgErrorCode(err) === PG_CHECK_VIOLATION && String((err as Error).message).includes('costing')) {
        throw new ConflictException("The costing method can't change after sales have been recorded");
      }
      if (pgErrorCode(err) === PG_CHECK_VIOLATION && String((err as Error).message).includes('currency')) {
        throw new ConflictException("The currency can't change after sales have been recorded in it");
      }
      throw err;
    } finally {
      this.policies.invalidate(auth.organizationId);
    }
  }

  private org(trx: Trx) {
    return trx.selectFrom('organizations').selectAll().executeTakeFirstOrThrow();
  }

  private async hasSales(trx: Trx): Promise<boolean> {
    return (await trx.selectFrom('sales').select('id').limit(1).executeTakeFirst()) !== undefined;
  }

  private async profileOf(trx: Trx, org: Awaited<ReturnType<SettingsService['org']>>): Promise<ProfileDto> {
    return {
      name: org.name,
      countryCode: org.country_code,
      currency: org.currency,
      currencyLocked: await this.hasSales(trx),
      timezone: org.timezone,
      phone: org.phone,
      email: org.email,
      address: org.address,
      businessType: org.business_type,
      language: org.language,
      logoUrl: org.logo_key ? (await this.storage.downloadUrl(org.logo_key, 'logo')).url : null,
    };
  }

  private async setBranches(trx: Trx, organizationId: string, bankAccountId: string, branchIds: string[]): Promise<void> {
    await trx.deleteFrom('bank_account_branches').where('bank_account_id', '=', bankAccountId).execute();
    if (branchIds.length > 0) {
      await trx
        .insertInto('bank_account_branches')
        .values(branchIds.map((location_id) => ({ organization_id: organizationId, bank_account_id: bankAccountId, location_id })))
        .execute();
    }
  }

  private async friendly<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      const code = pgErrorCode(err);
      if (code === PG_UNIQUE_VIOLATION) throw new ConflictException('This bank account is already listed');
      if (code === PG_FOREIGN_KEY_VIOLATION) throw new BadRequestException('Unknown branch');
      throw err;
    }
  }
}

function modulesDto(enabled: string[], alsoDisabled: string[]): ModulesDto {
  return {
    enabled: resolveModules(enabled).enabled,
    alwaysOn: ALWAYS_ON,
    alsoDisabled: alsoDisabled as ModulesDto['alsoDisabled'],
    dependencies: { ...MODULE_DEPENDENCIES },
  };
}

function stripUndefined<T extends object>(obj: T): Partial<T> {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as Partial<T>;
}
