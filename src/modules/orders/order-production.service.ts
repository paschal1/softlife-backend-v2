import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import type { AuthContext } from '../../auth/auth.types';
import { uuidv7 } from '../../common/ids/uuidv7';
import { TenantDatabase } from '../../database/tenant-database.service';
import { StorageService } from '../../storage/storage.service';
import { StockLedger } from '../inventory/stock-ledger.service';
import type { ApproveFileDto, OrderDto, RecordMaterialsDto, UpdateStageDto, UploadOrderFileDto } from './dto/orders.dto';
import { statusFromStages, type OrderStatus, type StageStatus } from './order-rules';
import { OrdersService } from './orders.service';

const MAX_FILE_BYTES = 6 * 1024 * 1024;
const WORKING: OrderStatus[] = ['confirmed', 'in_production', 'ready'];

/** The shop floor: stages, artwork and proofs, and materials used (which leave stock and count as the job's cost). */
@Injectable()
export class OrderProductionService {
  constructor(
    private readonly tenantDb: TenantDatabase,
    private readonly orders: OrdersService,
    private readonly storage: StorageService,
    private readonly ledger: StockLedger,
  ) {}

  /** Stage progress moves the order itself: first started = in production; all finished = ready. */
  async updateStage(auth: AuthContext, orderId: string, stageId: string, dto: UpdateStageDto): Promise<OrderDto> {
    await this.tenantDb.transaction(async (trx) => {
      const o = await this.orders.lock(trx, orderId);
      if (!WORKING.includes(o.status as OrderStatus)) throw new ConflictException(`This order is ${o.status.replace(/_/g, ' ')}: production hasn't started or has finished`);
      const stage = await trx.selectFrom('custom_order_stages').selectAll().where('id', '=', stageId).where('order_id', '=', orderId).forUpdate().executeTakeFirst();
      if (!stage) throw new NotFoundException('Stage not found');
      if (dto.assignedTo) {
        const person = await trx.selectFrom('users').select('is_active').where('id', '=', dto.assignedTo).executeTakeFirst();
        if (!person?.is_active) throw new BadRequestException('Assign the stage to an active member of staff');
      }
      const now = new Date();
      const set: Record<string, unknown> = {
        ...(dto.assignedTo !== undefined ? { assigned_to: dto.assignedTo } : {}),
        ...(dto.dueDate !== undefined ? { due_date: dto.dueDate } : {}),
        ...(dto.note !== undefined ? { note: dto.note?.trim() || null } : {}),
      };
      if (dto.status && dto.status !== stage.status) {
        set.status = dto.status;
        if (dto.status === 'in_progress') Object.assign(set, { started_at: stage.started_at ?? now, completed_at: null });
        if (dto.status === 'done') Object.assign(set, { started_at: stage.started_at ?? now, completed_at: now });
        if (dto.status === 'pending') Object.assign(set, { started_at: null, completed_at: null });
        if (dto.status === 'skipped') Object.assign(set, { completed_at: now });
      }
      if (Object.keys(set).length === 0) return;
      await trx.updateTable('custom_order_stages').set(set).where('id', '=', stageId).execute();

      const stages = await trx.selectFrom('custom_order_stages').select('status').where('order_id', '=', orderId).execute();
      const next = statusFromStages(o.status as OrderStatus, stages.map((s) => ({ status: s.status as StageStatus })));
      if (next !== o.status) {
        await trx.updateTable('custom_orders').set({ status: next, ready_at: next === 'ready' ? now : null }).where('id', '=', orderId).execute();
        await this.orders.record(trx, orderId, next, { stage: stage.name });
      }
      if (dto.status) await this.orders.record(trx, orderId, 'stage', { stage: stage.name, stageStatus: dto.status });
    });
    return this.orders.get(auth, orderId);
  }

  async uploadFile(auth: AuthContext, orderId: string, dto: UploadOrderFileDto): Promise<OrderDto> {
    const bytes = Buffer.from(dto.contentBase64.replace(/^data:[^;]+;base64,/, ''), 'base64');
    if (bytes.length === 0) throw new BadRequestException('The file is empty');
    if (bytes.length > MAX_FILE_BYTES) throw new BadRequestException('The file is too large (max 6 MB). Send a smaller version or a PDF.');
    const type = detectType(bytes);
    if (!type) throw new BadRequestException('Send artwork as PNG, JPG or PDF');
    const id = dto.id ?? uuidv7();
    const filename = dto.filename.replace(/[^\w.\- ()]/g, '_').slice(0, 120) || `file.${type.ext}`;

    await this.tenantDb.transaction(async (trx) => {
      if (await trx.selectFrom('custom_order_files').select('id').where('id', '=', id).executeTakeFirst()) return;
      const o = await this.orders.lock(trx, orderId);
      if (o.status === 'cancelled' || o.status === 'delivered') throw new ConflictException(`This order is ${o.status}`);
      const key = StorageService.keyFor(auth.organizationId, 'orders', orderId, `${id}.${type.ext}`);
      await this.storage.put(key, bytes, type.mime);
      await trx
        .insertInto('custom_order_files')
        .values({ id, organization_id: auth.organizationId, order_id: orderId, kind: dto.kind, filename, storage_key: key, content_type: type.mime, size_bytes: bytes.length, uploaded_by: auth.userId, approved_at: null, approved_by: null, approval_note: null })
        .execute();
      await this.orders.record(trx, orderId, 'file', { kind: dto.kind, filename });
    });
    return this.orders.get(auth, orderId);
  }

  /** Recorded by staff once the customer has agreed to the proof (by WhatsApp, in person, signed). */
  async approveFile(auth: AuthContext, orderId: string, fileId: string, dto: ApproveFileDto): Promise<OrderDto> {
    await this.tenantDb.transaction(async (trx) => {
      const file = await trx.selectFrom('custom_order_files').selectAll().where('id', '=', fileId).where('order_id', '=', orderId).forUpdate().executeTakeFirst();
      if (!file) throw new NotFoundException('File not found');
      if (file.approved_at) return;
      await trx.updateTable('custom_order_files').set({ approved_at: new Date(), approved_by: auth.userId, approval_note: dto.note?.trim() || null }).where('id', '=', fileId).execute();
      await this.orders.record(trx, orderId, 'artwork_approved', { filename: file.filename, note: dto.note ?? null });
    });
    return this.orders.get(auth, orderId);
  }

  /** Materials used leave stock now (by the usual costing rules) and become the job's cost. */
  async recordMaterials(auth: AuthContext, orderId: string, dto: RecordMaterialsDto): Promise<OrderDto> {
    await this.tenantDb.transaction(async (trx) => {
      const batchId = dto.id ?? uuidv7();
      if (await this.ledger.batchExists(trx, batchId)) return;
      const o = await this.orders.lock(trx, orderId);
      if (!WORKING.includes(o.status as OrderStatus)) throw new ConflictException(`Materials can be recorded while the work is under way (this order is ${o.status.replace(/_/g, ' ')})`);

      const entries = [];
      const factors = new Map<string, number>();
      for (const i of dto.items) {
        let factor = 1;
        if (i.unitId) {
          const unit = await trx.selectFrom('product_units').select(['factor', 'product_id']).where('id', '=', i.unitId).executeTakeFirst();
          if (unit?.product_id !== i.productId) throw new BadRequestException("That pack size doesn't belong to the item");
          factor = unit.factor;
        }
        factors.set(`${i.productId}:${i.batchId ?? ''}`, factor);
        entries.push({ productId: i.productId, locationId: o.location_id, type: 'job_use' as const, quantityDelta: -i.quantity * factor, lotId: i.batchId ?? null, referenceType: 'custom_order', referenceId: orderId, reason: `Order #${o.number}` });
      }
      const results = await this.ledger.record(trx, entries, { organizationId: auth.organizationId, actorId: auth.userId, batchId });
      await trx
        .insertInto('custom_order_materials')
        .values(results.map((r) => ({ id: uuidv7(), organization_id: auth.organizationId, order_id: orderId, product_id: r.productId, quantity: Math.abs(r.quantityDelta), cost_kobo: r.costMinor, stock_batch_id: batchId, created_by: auth.userId })))
        .execute();
      await this.orders.record(trx, orderId, 'materials', { costMinor: results.reduce((s, r) => s + r.costMinor, 0), items: results.length });
    });
    return this.orders.get(auth, orderId);
  }
}

/** The kind of file, from its first bytes (never from what the sender says). */
function detectType(b: Buffer): { mime: string; ext: string } | null {
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return { mime: 'image/png', ext: 'png' };
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { mime: 'image/jpeg', ext: 'jpg' };
  if (b.subarray(0, 5).toString('latin1') === '%PDF-') return { mime: 'application/pdf', ext: 'pdf' };
  return null;
}
