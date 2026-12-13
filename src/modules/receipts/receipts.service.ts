import { Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { AuthContext } from '../../auth/auth.types';
import { isUuid } from '../../common/ids/uuidv7';
import type { Env } from '../../config/env';
import type { Transaction } from 'kysely';
import type { DB } from '../../database/database.types';
import { TenantDatabase } from '../../database/tenant-database.service';
import { StorageService } from '../../storage/storage.service';
import { receiptSettings } from '../settings/policies';
import { taxLabel } from '../settings/taxes';
import { formatMoney } from '../../common/money';
import { SalesService } from '../sales/sales.service';
import { ReceiptData, renderHtml, renderText } from './receipt-format';

/**
 * Receipts as text (thermal printers) or HTML (screens, WhatsApp links).
 *
 * Share links are signed, not guessable: /receipts/{org}/{sale}/{signature}. Anyone holding
 * the link can view that one receipt and nothing else. Links stop working if
 * JWT_ACCESS_SECRET is rotated.
 */
@Injectable()
export class ReceiptsService {
  constructor(
    private readonly tenantDb: TenantDatabase,
    private readonly sales: SalesService,
    private readonly config: ConfigService<Env, true>,
    private readonly storage: StorageService,
  ) {}

  async render(viewer: AuthContext, saleId: string, format: 'html' | 'text', width: 32 | 48): Promise<string> {
    const data = await this.load(viewer.organizationId, viewer, saleId);
    return format === 'text' ? renderText(data, width) : renderHtml(data);
  }

  async shareLink(viewer: AuthContext, saleId: string): Promise<{ url: string }> {
    await this.load(viewer.organizationId, viewer, saleId); // checks the viewer may see it
    const base = this.config.get('PUBLIC_API_URL', { infer: true }).replace(/\/$/, '');
    return { url: `${base}/api/v1/receipts/${viewer.organizationId}/${saleId}/${this.sign(viewer.organizationId, saleId)}` };
  }

  /** Public: verifies the signature, then renders without a login. */
  async renderShared(organizationId: string, saleId: string, signature: string): Promise<string> {
    if (!isUuid(organizationId) || !isUuid(saleId) || !this.verify(organizationId, saleId, signature)) {
      throw new NotFoundException('Receipt not found');
    }
    return renderHtml(await this.load(organizationId, null, saleId));
  }

  private async load(organizationId: string, viewer: AuthContext | null, saleId: string): Promise<ReceiptData> {
    return this.tenantDb.forOrganization(organizationId, async (trx) => {
      const sale = await this.sales.detail(trx, viewer, saleId);
      const org = await trx.selectFrom('organizations').select(['name', 'timezone', 'currency', 'receipt_settings', 'logo_key']).executeTakeFirstOrThrow();
      const settings = receiptSettings(org.receipt_settings);
      const bankAccount = settings.showBankAccount ? await this.bankAccountFor(trx, sale.locationId) : null;
      const logoDataUri = settings.showLogo && org.logo_key ? await this.logoDataUri(org.logo_key) : null;
      const branch = await trx
        .selectFrom('locations')
        .select(['name', 'address', 'phone'])
        .where('id', '=', sale.locationId)
        .executeTakeFirstOrThrow();
      return {
        businessName: org.name,
        currency: org.currency,
        branchName: branch.name,
        branchAddress: branch.address,
        branchPhone: branch.phone,
        saleNumber: sale.number,
        occurredAt: sale.occurredAt,
        timezone: org.timezone,
        cashierName: sale.cashierName,
        registerName: sale.registerName,
        customerName: sale.customer?.name ?? null,
        orderType: sale.orderType,
        items: sale.items.map((i) => ({
          name: i.productName,
          quantity: i.quantity,
          unit: i.unit,
          unitPriceMinor: i.unitPriceMinor,
          discountMinor: i.discountMinor,
          lineTotalMinor: i.lineTotalMinor,
        })),
        subtotalMinor: sale.subtotalMinor,
        discountMinor: sale.discountMinor,
        totalMinor: sale.totalMinor,
        payments: sale.payments,
        changeMinor: sale.changeMinor,
        creditMinor: sale.creditMinor,
        delivery: sale.delivery
          ? {
              fulfilment: sale.delivery.fulfilment,
              address: sale.delivery.address,
              date: sale.delivery.date,
              // Only while it's still useful: once delivered or cancelled the code proves nothing.
              code: ['delivered', 'cancelled'].includes(sale.delivery.status) ? null : sale.delivery.confirmationCode,
              codMinor: sale.delivery.codMinor,
            }
          : null,
        status: sale.status,
        voidReason: sale.voidReason,
        settings,
        logoDataUri,
        bankAccount,
        taxes: sale.taxes.map((t) => ({
          label: taxLabel(t, (m) => formatMoney(m, org.currency, 'code')),
          amountMinor: t.taxMinor,
          inclusive: t.application === 'inclusive',
        })),
        creditDueDate: sale.creditDueDate,
      };
    });
  }

  /** The branch's default account if it has one, else any active account shown at the branch. */
  private async bankAccountFor(trx: Transaction<DB>, locationId: string) {
    const account = await trx
      .selectFrom('bank_accounts as a')
      .leftJoin('bank_account_branches as b', (join) => join.onRef('b.bank_account_id', '=', 'a.id').on('b.location_id', '=', locationId))
      .select(['a.bank_name', 'a.account_name', 'a.account_number'])
      .where('a.is_active', '=', true)
      .where((eb) => eb.or([eb('a.all_branches', '=', true), eb('b.location_id', 'is not', null)]))
      .orderBy('a.is_default', 'desc')
      .orderBy('a.created_at')
      .limit(1)
      .executeTakeFirst();
    return account ? { bankName: account.bank_name, accountName: account.account_name, accountNumber: account.account_number } : null;
  }

  /** The logo embedded in the page itself, so shared receipt links never expire their image. */
  private async logoDataUri(key: string): Promise<string | null> {
    try {
      const bytes = await this.storage.get(key);
      return `data:${key.endsWith('.png') ? 'image/png' : 'image/jpeg'};base64,${bytes.toString('base64')}`;
    } catch {
      return null;
    }
  }

  private sign(organizationId: string, saleId: string): string {
    return createHmac('sha256', this.config.get('JWT_ACCESS_SECRET', { infer: true }))
      .update(`receipt:${organizationId}:${saleId}`)
      .digest('base64url')
      .slice(0, 22); // 128+ bits is plenty for an unguessable link, and keeps it short
  }

  private verify(organizationId: string, saleId: string, signature: string): boolean {
    const expected = Buffer.from(this.sign(organizationId, saleId));
    const given = Buffer.from(signature);
    return expected.length === given.length && timingSafeEqual(expected, given);
  }
}
