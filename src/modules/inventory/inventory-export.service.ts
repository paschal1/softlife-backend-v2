import { Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import type { AuthContext } from '../../auth/auth.types';
import { minorDigits } from '../../common/money';
import { TenantDatabase } from '../../database/tenant-database.service';
import { CSV_BOM, csvRow } from '../audit/csv';
import { InventoryViewsService } from './inventory-views.service';

/** CSV exports that open in Excel and re-import cleanly (plain numbers, no thousands separators). */
@Injectable()
export class InventoryExportService {
  constructor(
    private readonly tenantDb: TenantDatabase,
    private readonly views: InventoryViewsService,
  ) {}

  async items(auth: AuthContext): Promise<string> {
    return this.tenantDb.transaction(async (trx) => {
      const money = await this.money(trx);
      const seeCost = auth.permissions.has('costs.view');
      const products = await trx.selectFrom('products').selectAll().orderBy('name').execute();
      const packs = await trx.selectFrom('product_units').selectAll().where('is_active', '=', true).orderBy('factor').execute();
      const lines = [
        csvRow(['name', 'type', 'category', 'sku', 'barcode', 'unit', 'price', 'wholesale_price', ...(seeCost ? ['cost', 'average_cost'] : []), 'tracks_stock', 'tracks_batches', 'reorder_level', 'expiry_warning_days', 'active', 'pack_sizes']),
        ...products.map((p) =>
          csvRow([
            p.name, p.item_type, p.category, p.sku, p.barcode, p.unit, money(p.selling_price_kobo), money(p.wholesale_price_kobo),
            ...(seeCost ? [money(p.cost_price_kobo), money(Number(p.average_cost))] : []),
            yes(p.tracks_stock), yes(p.tracks_batches), p.reorder_level, p.expiry_warning_days, yes(p.is_active),
            packs.filter((u) => u.product_id === p.id).map((u) => `${u.name}=${u.factor}${u.selling_price_kobo !== null ? ` @ ${money(u.selling_price_kobo)}` : ''}`).join('; '),
          ]),
        ),
      ];
      return CSV_BOM + lines.join('\r\n') + '\r\n';
    });
  }

  async stock(auth: AuthContext, locationId?: string): Promise<string> {
    return this.tenantDb.transaction(async (trx) => {
      const money = await this.money(trx);
      const seeCost = auth.permissions.has('costs.view');
      const rows = await sql<{ branch: string; name: string; sku: string | null; unit: string; available: number; damaged: number; quarantine: number; value: string }>`
        select loc.name as branch, p.name, p.sku, p.unit,
               coalesce(s.quantity, 0)::int as available,
               coalesce((select sum(v.quantity) from stock_lot_levels v join stock_lots l on l.id = v.lot_id
                          where l.product_id = p.id and l.location_id = loc.id and v.condition = 'damaged'), 0)::int as damaged,
               coalesce((select sum(v.quantity) from stock_lot_levels v join stock_lots l on l.id = v.lot_id
                          where l.product_id = p.id and l.location_id = loc.id and v.condition = 'quarantine'), 0)::int as quarantine,
               (greatest(coalesce(s.quantity, 0), 0) * p.average_cost)::text as value
          from products p
          cross join locations loc
          left join stock_levels s on s.product_id = p.id and s.location_id = loc.id
         where p.tracks_stock and loc.is_active ${locationId ? sql`and loc.id = ${locationId}` : sql``}
         order by loc.name, p.name`.execute(trx);
      const lines = [
        csvRow(['branch', 'item', 'sku', 'unit', 'available', 'damaged', 'quarantine', ...(seeCost ? ['value_at_average_cost'] : [])]),
        ...rows.rows.map((r) => csvRow([r.branch, r.name, r.sku, r.unit, r.available, r.damaged, r.quarantine, ...(seeCost ? [money(Number(r.value))] : [])])),
      ];
      return CSV_BOM + lines.join('\r\n') + '\r\n';
    });
  }

  async batches(auth: AuthContext, locationId?: string): Promise<string> {
    const batches = await this.views.batches(auth, { locationId, status: 'all' });
    const money = await this.tenantDb.transaction((trx) => this.money(trx));
    const seeCost = auth.permissions.has('costs.view');
    const lines = [
      csvRow(['branch', 'item', 'batch_number', 'expiry_date', 'days_to_expiry', 'expiry_status', 'available', 'damaged', 'quarantine', 'supplier', 'received', ...(seeCost ? ['unit_cost', 'value'] : [])]),
      ...batches.map((b) =>
        csvRow([
          b.locationName, b.productName, b.batchNumber, b.expiryDate, b.daysToExpiry, b.expiryStatus, b.available, b.damaged, b.quarantine,
          b.supplierName, b.receivedAt.toISOString().slice(0, 10), ...(seeCost ? [money(b.unitCostMinor), money(b.valueMinor)] : []),
        ]),
      ),
    ];
    return CSV_BOM + lines.join('\r\n') + '\r\n';
  }

  private async money(trx: Parameters<Parameters<TenantDatabase['transaction']>[0]>[0]) {
    const { currency } = await trx.selectFrom('organizations').select('currency').executeTakeFirstOrThrow();
    const digits = minorDigits(currency);
    return (minor: number | null) => (minor === null ? '' : (Math.round(minor) / 10 ** digits).toFixed(digits));
  }
}

const yes = (b: boolean) => (b ? 'yes' : 'no');
