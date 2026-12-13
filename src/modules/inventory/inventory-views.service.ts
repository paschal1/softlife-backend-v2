import { Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import type { AuthContext } from '../../auth/auth.types';
import { TenantDatabase } from '../../database/tenant-database.service';
import { daysBetween, localParts } from '../../jobs/local-time';
import type { BatchDto, BatchesQueryDto, InventoryDashboardDto } from './dto/inventory-views.dto';

/** The inventory dashboard cards and the batches list (Inventory brief: navigation & batches). */
@Injectable()
export class InventoryViewsService {
  constructor(private readonly tenantDb: TenantDatabase) {}

  async dashboard(auth: AuthContext, locationId?: string): Promise<InventoryDashboardDto> {
    return this.tenantDb.transaction(async (trx) => {
      const org = await trx.selectFrom('organizations').select(['timezone', 'costing_method', 'default_expiry_warning_days']).executeTakeFirstOrThrow();
      const today = localParts(new Date(), org.timezone).date;
      const where = locationId ? sql`and l.location_id = ${locationId}` : sql``;

      const levels = await sql<{ low: number; out: number }>`
        select
          count(*) filter (where coalesce(s.quantity, 0) > 0 and p.reorder_level is not null and s.quantity <= p.reorder_level)::int as low,
          count(*) filter (where coalesce(s.quantity, 0) <= 0)::int as out
        from products p
        cross join (select id from locations where is_active ${locationId ? sql`and id = ${locationId}` : sql``}) loc
        left join stock_levels s on s.product_id = p.id and s.location_id = loc.id
        where p.tracks_stock and p.is_active`.execute(trx);

      const lots = await sql<{ expiring: number; expired: number; held: number; value: string }>`
        select
          count(*) filter (where v.available > 0 and l.expiry_date >= ${today}::date
                             and l.expiry_date <= ${today}::date + coalesce(p.expiry_warning_days, ${org.default_expiry_warning_days}))::int as expiring,
          count(*) filter (where v.available > 0 and l.expiry_date < ${today}::date)::int as expired,
          count(*) filter (where v.held > 0)::int as held,
          coalesce(sum(v.available * ${org.costing_method === 'weighted_average' ? sql`p.average_cost` : sql`l.unit_cost`}), 0)::text as value
        from stock_lots l
        join products p on p.id = l.product_id
        join (
          select lot_id,
                 sum(quantity) filter (where condition = 'available') as available,
                 sum(quantity) filter (where condition <> 'available') as held
          from stock_lot_levels group by lot_id
        ) v on v.lot_id = l.id
        where true ${where}`.execute(trx);

      const l = levels.rows[0]!;
      const b = lots.rows[0]!;
      return {
        stockValueMinor: auth.permissions.has('costs.view') ? Math.round(Number(b.value)) : null,
        lowStock: Number(l.low),
        outOfStock: Number(l.out),
        expiringSoon: Number(b.expiring),
        expired: Number(b.expired),
        damagedOrQuarantined: Number(b.held),
        pendingApproval: 0,
      };
    });
  }

  async batches(auth: AuthContext, q: BatchesQueryDto): Promise<BatchDto[]> {
    return this.tenantDb.transaction(async (trx) => {
      const org = await trx.selectFrom('organizations').select(['timezone', 'default_expiry_warning_days']).executeTakeFirstOrThrow();
      const today = localParts(new Date(), org.timezone).date;
      const status = q.status ?? 'all';

      const rows = await trx
        .selectFrom('stock_lots as l')
        .innerJoin('products as p', 'p.id', 'l.product_id')
        .innerJoin('locations as loc', 'loc.id', 'l.location_id')
        .innerJoin(
          (eb) =>
            eb
              .selectFrom('stock_lot_levels')
              .select([
                'lot_id',
                sql<number>`coalesce(sum(quantity) filter (where condition = 'available'), 0)::int`.as('available'),
                sql<number>`coalesce(sum(quantity) filter (where condition = 'damaged'), 0)::int`.as('damaged'),
                sql<number>`coalesce(sum(quantity) filter (where condition = 'quarantine'), 0)::int`.as('quarantine'),
              ])
              .groupBy('lot_id')
              .as('v'),
          (join) => join.onRef('v.lot_id', '=', 'l.id'),
        )
        .select([
          'l.id', 'l.product_id', 'p.name as product_name', 'p.unit', 'l.location_id', 'loc.name as location_name',
          'l.batch_number', 'l.expiry_date', 'l.unit_cost', 'l.supplier_name', 'l.source', 'l.received_at',
          'p.expiry_warning_days', 'v.available', 'v.damaged', 'v.quarantine',
        ])
        .where(sql<boolean>`v.available + v.damaged + v.quarantine > 0`)
        .$if(!!q.locationId, (qb) => qb.where('l.location_id', '=', q.locationId!))
        .$if(!!q.productId, (qb) => qb.where('l.product_id', '=', q.productId!))
        .$if(status === 'available', (qb) => qb.where('v.available', '>', 0))
        .$if(status === 'damaged', (qb) => qb.where('v.damaged', '>', 0))
        .$if(status === 'quarantine', (qb) => qb.where('v.quarantine', '>', 0))
        .$if(status === 'expired', (qb) => qb.where('v.available', '>', 0).where('l.expiry_date', '<', today))
        .$if(status === 'expiring', (qb) =>
          qb
            .where('v.available', '>', 0)
            .where('l.expiry_date', '>=', today)
            .where(sql<boolean>`l.expiry_date <= ${today}::date + coalesce(p.expiry_warning_days, ${org.default_expiry_warning_days})`),
        )
        .orderBy(sql`l.expiry_date asc nulls last`)
        .orderBy('l.received_at')
        .limit(500)
        .execute();

      const seeCost = auth.permissions.has('costs.view');
      return rows.map((r) => {
        const days = r.expiry_date ? daysBetween(today, r.expiry_date) : null;
        const window = r.expiry_warning_days ?? org.default_expiry_warning_days;
        const unitCost = Number(r.unit_cost);
        return {
          id: r.id,
          productId: r.product_id,
          productName: r.product_name,
          unit: r.unit,
          locationId: r.location_id,
          locationName: r.location_name,
          batchNumber: r.batch_number,
          expiryDate: r.expiry_date,
          daysToExpiry: days,
          expiryStatus: days === null ? 'no_expiry' : days < 0 ? 'expired' : days <= window ? 'expiring' : 'ok',
          available: r.available,
          damaged: r.damaged,
          quarantine: r.quarantine,
          unitCostMinor: seeCost ? Math.round(unitCost * 100) / 100 : null,
          valueMinor: seeCost ? Math.round(unitCost * (r.available + r.damaged + r.quarantine)) : null,
          supplierName: r.supplier_name,
          source: r.source,
          receivedAt: r.received_at,
        };
      });
    });
  }
}
