import { BadRequestException, Injectable } from '@nestjs/common';
import type { Transaction } from 'kysely';
import type { AuthContext } from '../../auth/auth.types';
import { csvRecords } from '../../common/csv-parse';
import { uuidv7 } from '../../common/ids/uuidv7';
import { minorDigits } from '../../common/money';
import type { DB } from '../../database/database.types';
import { TenantDatabase } from '../../database/tenant-database.service';
import { EventPublisher } from '../../events/event-publisher.service';
import { EventTypes } from '../../events/event-types';
import { TYPE_DEFAULTS } from '../products/item-types';
import type { ImportFileDto, ImportOpeningStockDto, ImportResultDto, ImportRowDto } from './dto/inventory-import.dto';
import { parseAmount, parseDate, parseWhole, readItemRow, type ItemRow } from './import-rules';
import { StockLedger, type LedgerEntry } from './stock-ledger.service';

type Trx = Transaction<DB>;
const MAX_ROWS = 5000;

export const ITEMS_TEMPLATE =
  'name,type,category,sku,barcode,unit,price,wholesale_price,cost,tracks_stock,tracks_batches,reorder_level,expiry_warning_days,pack_name,pack_size,pack_price,pack_barcode\r\n' +
  'Paracetamol 500mg,resale,Medicines,PCM500,6151100001234,tablet,50,,30,yes,yes,200,90,pack,100,4200,6151100009999\r\n' +
  'Sachet water (bag),finished,Water,SW-BAG,,bag,300,250,,yes,no,50,,,,,\r\n' +
  'Preforms 18g,raw material,Packaging,PF18,,piece,,,25,yes,no,5000,,carton,1000,,\r\n';

export const OPENING_STOCK_TEMPLATE =
  'item,branch,quantity,unit,unit_cost,batch_number,expiry_date\r\n' +
  'PCM500,Main,12,pack,3000,B2391,31/03/2027\r\n' +
  'Sachet water (bag),Main,340,,180,,\r\n';

/**
 * Bulk import (Inventory brief): check every row first, then apply all-or-nothing.
 * Items match existing ones by SKU, then barcode, then name, so re-importing updates.
 */
@Injectable()
export class InventoryImportService {
  constructor(
    private readonly tenantDb: TenantDatabase,
    private readonly ledger: StockLedger,
    private readonly events: EventPublisher,
  ) {}

  async importItems(auth: AuthContext, dto: ImportFileDto): Promise<ImportResultDto> {
    const { headers, records } = csvRecords(dto.csv);
    if (!headers.includes('name')) throw new BadRequestException('The first row must be the column headers, including "name". Download the template to start.');
    if (records.length > MAX_ROWS) throw new BadRequestException(`Up to ${MAX_ROWS} rows per file; this one has ${records.length}`);

    return this.tenantDb.transaction(async (trx) => {
      const org = await trx.selectFrom('organizations').select('currency').executeTakeFirstOrThrow();
      const digits = minorDigits(org.currency);
      const existing = await trx.selectFrom('products').select(['id', 'name', 'sku', 'barcode', 'category']).execute();
      const bySku = new Map(existing.filter((p) => p.sku).map((p) => [p.sku!.toLowerCase(), p]));
      const byBarcode = new Map(existing.filter((p) => p.barcode).map((p) => [p.barcode!, p]));
      const byName = new Map(existing.map((p) => [p.name.toLowerCase(), p]));
      const categories = new Set(existing.map((p) => p.category).filter(Boolean));
      const seen = new Map<string, number>();

      const plan: { row: ImportRowDto; value: ItemRow | null; productId: string | null }[] = [];
      records.forEach((record, i) => {
        const rowNo = i + 2;
        const { value, errors } = readItemRow(record, digits);
        const messages = [...errors];
        const warnings: string[] = [];
        let productId: string | null = null;
        if (value) {
          const match = (value.sku && bySku.get(value.sku.toLowerCase())) || (value.barcode && byBarcode.get(value.barcode)) || byName.get(value.name.toLowerCase());
          productId = match ? match.id : null;
          const key = productId ?? `new:${(value.sku ?? value.name).toLowerCase()}`;
          if (seen.has(key)) messages.push(`The same item is already on row ${seen.get(key)}`);
          seen.set(key, rowNo);
          const sellable = TYPE_DEFAULTS[value.itemType ?? 'resale'].sellable;
          if (!productId && sellable && value.priceMinor === null) messages.push('Price is required for a new item sold at the till');
          const barcodeOwner = value.barcode ? byBarcode.get(value.barcode) : undefined;
          if (barcodeOwner && barcodeOwner.id !== productId) messages.push(`Barcode already belongs to ${barcodeOwner.name}`);
          if (value.category && !categories.has(value.category)) warnings.push(`New category "${value.category}" will be created`);
          if (value.pack) warnings.push(`Pack size: 1 ${value.pack.name} = ${value.pack.factor} ${value.unit ?? 'units'}`);
        }
        plan.push({
          value: messages.length ? null : value,
          productId,
          row: {
            row: rowNo,
            status: messages.length ? 'error' : warnings.length ? 'warning' : 'ok',
            action: messages.length ? 'skip' : productId ? 'update' : 'create',
            label: value?.name || record.name || `Row ${rowNo}`,
            messages: [...messages, ...warnings],
          },
        });
      });

      const errors = plan.filter((p) => p.row.status === 'error').length;
      const result = (applied: boolean): ImportResultDto => ({
        applied,
        summary: {
          ready: plan.filter((p) => p.row.status !== 'error').length,
          warnings: plan.filter((p) => p.row.status === 'warning').length,
          errors,
          created: applied ? plan.filter((p) => p.row.action === 'create').length : 0,
          updated: applied ? plan.filter((p) => p.row.action === 'update').length : 0,
        },
        rows: plan.map((p) => p.row),
      });
      if (dto.dryRun || errors > 0) return result(false);

      for (const p of plan) await this.applyItem(trx, auth, p.value!, p.productId);
      await this.events.record(trx, {
        type: EventTypes.InventoryImported,
        aggregateType: 'organization',
        aggregateId: auth.organizationId,
        payload: { kind: 'items', created: plan.filter((p) => p.row.action === 'create').length, updated: plan.filter((p) => p.row.action === 'update').length },
      });
      return result(true);
    });
  }

  async importOpeningStock(auth: AuthContext, dto: ImportOpeningStockDto): Promise<ImportResultDto> {
    const { headers, records } = csvRecords(dto.csv);
    for (const h of ['item', 'quantity']) {
      if (!headers.includes(h)) throw new BadRequestException(`Missing the "${h}" column. Download the template to start.`);
    }
    if (!dto.locationId && !headers.includes('branch')) throw new BadRequestException('Choose a branch, or add a "branch" column');
    if (records.length > MAX_ROWS) throw new BadRequestException(`Up to ${MAX_ROWS} rows per file; this one has ${records.length}`);

    return this.tenantDb.transaction(async (trx) => {
      const batchId = dto.id ?? uuidv7();
      const org = await trx.selectFrom('organizations').select('currency').executeTakeFirstOrThrow();
      const digits = minorDigits(org.currency);
      const products = await trx.selectFrom('products').select(['id', 'name', 'sku', 'barcode', 'unit', 'tracks_stock', 'tracks_batches']).execute();
      const packs = await trx.selectFrom('product_units').select(['id', 'product_id', 'name', 'factor']).where('is_active', '=', true).execute();
      const branches = await trx.selectFrom('locations').select(['id', 'name']).where('is_active', '=', true).execute();
      const find = (key: string) => {
        const k = key.trim().toLowerCase();
        return products.find((p) => p.sku?.toLowerCase() === k) ?? products.find((p) => p.barcode === key.trim()) ?? products.find((p) => p.name.toLowerCase() === k);
      };

      const entries: LedgerEntry[] = [];
      const rows: ImportRowDto[] = records.map((r, i) => {
        const rowNo = i + 2;
        const messages: string[] = [];
        const product = r.item ? find(r.item) : undefined;
        if (!r.item) messages.push('Item is required (SKU, barcode or name)');
        else if (!product) messages.push(`No item matches "${r.item}". Import items first.`);
        else if (!product.tracks_stock) messages.push(`${product.name} doesn't track stock`);

        const branch = dto.locationId ? branches.find((b) => b.id === dto.locationId) : branches.find((b) => b.name.toLowerCase() === (r.branch ?? '').trim().toLowerCase());
        if (!branch) messages.push(dto.locationId ? 'Unknown branch' : `No active branch named "${r.branch ?? ''}"`);

        const quantity = parseWhole(r.quantity ?? '');
        if (quantity === 'invalid' || quantity === null || quantity <= 0) messages.push('Quantity must be a whole number above zero');

        let factor = 1;
        const unitName = (r.unit ?? '').trim().toLowerCase();
        if (product && unitName && unitName !== product.unit.toLowerCase()) {
          const pack = packs.find((u) => u.product_id === product.id && u.name.toLowerCase() === unitName);
          if (pack) factor = pack.factor;
          else messages.push(`${product.name} has no pack size called "${r.unit}"`);
        }
        const cost = parseAmount(r.unit_cost ?? '', digits);
        if (cost === 'invalid') messages.push('Unit cost must be a number');
        const expiry = parseDate(r.expiry_date ?? '');
        if (expiry === 'invalid') messages.push('Expiry date must be a real date, as YYYY-MM-DD or DD/MM/YYYY');
        if (product?.tracks_batches && !expiry) messages.push(`${product.name} tracks expiry: give an expiry date`);

        if (messages.length === 0) {
          entries.push({
            productId: product!.id,
            locationId: branch!.id,
            type: 'opening',
            quantityDelta: (quantity as number) * factor,
            unitCostMinor: cost === null ? null : (cost as number) / factor,
            reason: 'Opening stock import',
            lot: { batchNumber: r.batch_number?.trim() || null, expiryDate: (expiry as string | null) ?? null },
          });
        }
        return {
          row: rowNo,
          status: messages.length ? 'error' : 'ok',
          action: messages.length ? 'skip' : 'add_stock',
          label: product ? `${product.name} × ${r.quantity}${r.unit ? ` ${r.unit}` : ''} at ${branch?.name ?? '?'}` : r.item || `Row ${rowNo}`,
          messages,
        } satisfies ImportRowDto;
      });

      const errors = rows.filter((r) => r.status === 'error').length;
      const result = (applied: boolean): ImportResultDto => ({
        applied,
        summary: { ready: rows.length - errors, warnings: 0, errors, created: applied ? entries.length : 0, updated: 0 },
        rows,
      });
      if (dto.dryRun || errors > 0) return result(false);
      if (await this.ledger.batchExists(trx, batchId)) return result(true); // confirmed twice: already in

      await this.ledger.record(trx, entries, { organizationId: auth.organizationId, actorId: auth.userId, batchId });
      await this.events.record(trx, {
        type: EventTypes.InventoryImported,
        aggregateType: 'stock_batch',
        aggregateId: batchId,
        payload: { kind: 'opening_stock', lines: entries.length },
      });
      return result(true);
    });
  }

  private async applyItem(trx: Trx, auth: AuthContext, v: ItemRow, productId: string | null): Promise<void> {
    let id = productId;
    if (!id) {
      const type = v.itemType ?? 'resale';
      const d = TYPE_DEFAULTS[type];
      id = uuidv7();
      await trx
        .insertInto('products')
        .values({
          id,
          organization_id: auth.organizationId,
          name: v.name,
          sku: v.sku,
          barcode: v.barcode,
          category: v.category,
          unit: v.unit ?? 'piece',
          selling_price_kobo: v.priceMinor ?? 0,
          wholesale_price_kobo: v.wholesalePriceMinor,
          cost_price_kobo: v.costMinor ?? 0,
          average_cost: v.costMinor ?? 0,
          tracks_stock: v.tracksStock ?? d.tracksStock,
          tracks_batches: v.tracksBatches ?? false,
          reorder_level: v.reorderLevel,
          expiry_warning_days: v.expiryWarningDays,
          item_type: type,
          is_sellable: d.sellable,
          is_purchasable: d.purchasable,
        })
        .execute();
    } else {
      // Only the cells that were filled in change an existing item.
      const set = Object.fromEntries(
        Object.entries({
          item_type: v.itemType,
          category: v.category,
          sku: v.sku,
          barcode: v.barcode,
          unit: v.unit,
          selling_price_kobo: v.priceMinor,
          wholesale_price_kobo: v.wholesalePriceMinor,
          tracks_stock: v.tracksStock,
          tracks_batches: v.tracksBatches,
          reorder_level: v.reorderLevel,
          expiry_warning_days: v.expiryWarningDays,
        }).filter(([, value]) => value !== null),
      );
      if (Object.keys(set).length) await trx.updateTable('products').set(set).where('id', '=', id).execute();
    }
    if (v.pack) {
      const pack = await trx.selectFrom('product_units').select('id').where('product_id', '=', id).where((eb) => eb(eb.fn('lower', ['name']), '=', v.pack!.name.toLowerCase())).executeTakeFirst();
      if (pack) {
        await trx
          .updateTable('product_units')
          .set({ ...(v.pack.priceMinor !== null ? { selling_price_kobo: v.pack.priceMinor } : {}), ...(v.pack.barcode ? { barcode: v.pack.barcode } : {}) })
          .where('id', '=', pack.id)
          .execute();
      } else {
        await trx
          .insertInto('product_units')
          .values({ id: uuidv7(), organization_id: auth.organizationId, product_id: id, name: v.pack.name, factor: v.pack.factor, barcode: v.pack.barcode, selling_price_kobo: v.pack.priceMinor, wholesale_price_kobo: null })
          .execute();
      }
    }
  }
}
