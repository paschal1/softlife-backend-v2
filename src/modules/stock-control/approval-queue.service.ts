import { BadRequestException, Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import type { AuthContext } from '../../auth/auth.types';
import { TenantDatabase } from '../../database/tenant-database.service';
import { DocumentApproval } from '../approvals/document-approval.service';
import type { ApprovalAction } from '../approvals/approval-rules';
import { GoodsReceiptsService } from '../procurement/goods-receipts.service';
import { PurchaseOrdersService } from '../procurement/purchase-orders.service';
import type { QueueItemDto, QueueKind } from './dto/stock-control.dto';
import { StockCountsService } from './stock-counts.service';
import { TransfersService } from './transfers.service';

const ACTION: Record<QueueKind, ApprovalAction> = {
  purchase_order: 'purchase_order',
  goods_receipt: 'receive_stock',
  stock_count: 'adjust_stock',
  transfer: 'transfer_stock',
};

/** Everything waiting for approval, in one list (Inventory brief: the approval queue). */
@Injectable()
export class ApprovalQueueService {
  constructor(
    private readonly tenantDb: TenantDatabase,
    private readonly approval: DocumentApproval,
    private readonly orders: PurchaseOrdersService,
    private readonly receipts: GoodsReceiptsService,
    private readonly counts: StockCountsService,
    private readonly transfers: TransfersService,
  ) {}

  async list(auth: AuthContext): Promise<QueueItemDto[]> {
    const rows = await this.tenantDb.transaction(async (trx) => {
      const r = await sql<{ kind: QueueKind; id: string; number: number; title: string; submitted_by: string; name: string; submitted_at: Date; value: string | null }>`
        select 'purchase_order' as kind, o.id, o.number, 'Purchase order #' || o.number || ' to ' || s.name as title,
               o.created_by as submitted_by, u.full_name as name, coalesce(o.submitted_at, o.created_at) as submitted_at,
               (select sum(quantity * unit_price_kobo) from purchase_order_lines where purchase_order_id = o.id)::text as value
          from purchase_orders o join suppliers s on s.id = o.supplier_id join users u on u.id = o.created_by
         where o.status = 'pending_approval'
        union all
        select 'goods_receipt', g.id, g.number,
               'Delivery #' || g.number || coalesce(' from ' || g.supplier_name, case when g.opening then ' (opening stock)' else '' end) || ' at ' || l.name,
               g.submitted_by, u.full_name, g.created_at,
               (select sum(coalesce(unit_cost_kobo, 0) * (quantity + damaged_quantity)) from goods_receipt_lines where goods_receipt_id = g.id)::text
          from goods_receipts g join locations l on l.id = g.location_id join users u on u.id = g.submitted_by
         where g.status = 'pending_approval'
        union all
        select 'stock_count', c.id, c.number, 'Stock count #' || c.number || ' at ' || l.name,
               c.started_by, u.full_name, coalesce(c.submitted_at, c.started_at), null
          from stock_counts c join locations l on l.id = c.location_id join users u on u.id = c.started_by
         where c.status = 'pending_approval'
        union all
        select 'transfer', t.id, t.number, 'Transfer #' || t.number || ': ' || f.name || ' → ' || d.name,
               t.created_by, u.full_name, t.created_at, null
          from stock_transfers t join locations f on f.id = t.from_location_id join locations d on d.id = t.to_location_id join users u on u.id = t.created_by
         where t.status = 'pending_approval'
        order by submitted_at`.execute(trx);
      return r.rows;
    });

    const seeCost = auth.permissions.has('costs.view');
    const out: QueueItemDto[] = [];
    for (const r of rows) {
      let flags: string[] = [];
      let value = r.value === null ? null : Math.round(Number(r.value));
      if (r.kind === 'goods_receipt') flags = (await this.receipts.get(auth, r.id)).differences.map((d) => `${d.productName}: ${d.message}`);
      if (r.kind === 'stock_count') {
        const count = await this.counts.get(auth, r.id, true);
        value = count.varianceValueMinor;
        flags = count.lines.filter((l) => l.variance).slice(0, 5).map((l) => `${l.productName}: ${l.variance! > 0 ? '+' : ''}${l.variance} ${l.unit} (${l.reason ?? 'no reason'})`);
      }
      out.push({
        kind: r.kind,
        id: r.id,
        number: Number(r.number),
        title: r.title,
        submittedBy: r.submitted_by,
        submittedByName: r.name,
        submittedAt: r.submitted_at,
        valueMinor: seeCost ? value : null,
        flags,
        canDecide: this.approval.canDecide(auth, ACTION[r.kind], r.submitted_by),
      });
    }
    return out;
  }

  async decide(auth: AuthContext, kind: QueueKind, id: string, approve: boolean, note?: string): Promise<{ kind: QueueKind; id: string; status: string }> {
    if (!approve && !note?.trim()) throw new BadRequestException('Say why it was rejected');
    switch (kind) {
      case 'purchase_order':
        return { kind, id, status: (await this.orders.decide(auth, id, approve, note)).status };
      case 'goods_receipt':
        return { kind, id, status: (await this.receipts.decide(auth, id, approve, note)).status };
      case 'stock_count':
        return { kind, id, status: (await this.counts.decide(auth, id, approve, note)).status };
      case 'transfer':
        return { kind, id, status: (await this.transfers.decide(auth, id, approve, note)).status };
    }
  }
}
