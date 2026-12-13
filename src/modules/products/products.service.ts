import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import type { Selectable, Transaction } from 'kysely';
import type { AuthContext } from '../../auth/auth.types';
import { PG_FOREIGN_KEY_VIOLATION, PG_UNIQUE_VIOLATION, pgErrorCode } from '../../common/db/pg-errors';
import { uuidv7 } from '../../common/ids/uuidv7';
import { decodeCursor, encodeCursor, likeEscape } from '../../common/pagination';
import type { DB, JsonValue, ProductsTable, ProductUnitsTable } from '../../database/database.types';
import { TenantDatabase } from '../../database/tenant-database.service';
import { EventPublisher } from '../../events/event-publisher.service';
import { EventTypes } from '../../events/event-types';
import { StockLedger } from '../inventory/stock-ledger.service';
import { TYPE_DEFAULTS } from './item-types';
import type {
  CreateProductDto,
  ListProductsQueryDto,
  ProductDetailDto,
  ProductDto,
  ProductPageDto,
  UpdateProductDto,
  PackSizeInputDto,
  UpdatePackSizeDto,
} from './dto/products.dto';

type Trx = Transaction<DB>;
type ProductRow = Selectable<ProductsTable>;

const UNIQUE_MESSAGES: Record<string, string> = {
  product_units_name_uidx: 'This product already has a pack size with that name',
  product_units_barcode_uidx: 'Another pack size already uses this barcode',
  products_org_name_uidx: 'A product with this name already exists',
  products_org_sku_uidx: 'Another product already uses this SKU',
  products_org_barcode_uidx: 'Another product already uses this barcode',
};

/** Fields whose changes are recorded on product.updated (before/after). */
const TRACKED_FIELDS = [
  ['name', 'name'],
  ['sku', 'sku'],
  ['barcode', 'barcode'],
  ['category', 'category'],
  ['unit', 'unit'],
  ['sellingPriceMinor', 'selling_price_kobo'],
  ['wholesalePriceMinor', 'wholesale_price_kobo'],
  ['costPriceMinor', 'cost_price_kobo'],
  ['reorderLevel', 'reorder_level'],
  ['isActive', 'is_active'],
  ['itemType', 'item_type'],
  ['isSellable', 'is_sellable'],
  ['isPurchasable', 'is_purchasable'],
  ['tracksBatches', 'tracks_batches'],
  ['expiryWarningDays', 'expiry_warning_days'],
  ['purchaseUnitId', 'purchase_unit_id'],
  ['displayUnitId', 'display_unit_id'],
] as const;

@Injectable()
export class ProductsService {
  constructor(
    private readonly tenantDb: TenantDatabase,
    private readonly ledger: StockLedger,
    private readonly events: EventPublisher,
  ) {}

  async create(auth: AuthContext, dto: CreateProductDto): Promise<ProductDetailDto> {
    const itemType = dto.itemType ?? 'resale';
    const defaults = TYPE_DEFAULTS[itemType];
    const tracksStock = dto.tracksStock ?? defaults.tracksStock;
    const tracksBatches = dto.tracksBatches ?? false;
    if (tracksBatches && !tracksStock) throw new BadRequestException('Only items that track stock can track batches');
    if (tracksBatches && dto.openingStock?.some((o) => !o.expiryDate)) {
      throw new BadRequestException('This item tracks expiry: give each opening stock line an expiry date');
    }
    const purchasePacks = dto.packSizes?.filter((u) => u.isPurchaseUnit) ?? [];
    const displayPacks = dto.packSizes?.filter((u) => u.isDisplayUnit) ?? [];
    if (purchasePacks.length > 1 || displayPacks.length > 1) throw new BadRequestException('Only one pack size can be the purchase unit, and one the display unit');
    if (!tracksStock && dto.openingStock?.length) {
      throw new BadRequestException('Opening stock only applies to products that track stock');
    }

    return this.withFriendlyErrors(() =>
      this.tenantDb.transaction(async (trx) => {
        if (dto.id) {
          const existing = await trx.selectFrom('products').select('id').where('id', '=', dto.id).executeTakeFirst();
          if (existing) return this.detail(trx, auth, existing.id);
        }
        const id = dto.id ?? uuidv7();

        const product = await trx
          .insertInto('products')
          .values({
            id,
            organization_id: auth.organizationId,
            name: dto.name.trim(),
            sku: clean(dto.sku),
            barcode: clean(dto.barcode),
            category: clean(dto.category),
            unit: clean(dto.unit) ?? 'piece',
            selling_price_kobo: dto.sellingPriceMinor,
            wholesale_price_kobo: dto.wholesalePriceMinor ?? null,
            cost_price_kobo: dto.costPriceMinor ?? 0,
            tracks_stock: tracksStock,
            reorder_level: dto.reorderLevel ?? null,
            item_type: itemType,
            is_sellable: dto.isSellable ?? defaults.sellable,
            is_purchasable: dto.isPurchasable ?? defaults.purchasable,
            tracks_batches: tracksBatches,
            expiry_warning_days: dto.expiryWarningDays ?? null,
            average_cost: dto.costPriceMinor ?? 0,
          })
          .returningAll()
          .executeTakeFirstOrThrow();

        if (dto.packSizes?.length) {
          const packs = dto.packSizes.map((u) => ({ ...u, id: uuidv7() }));
          await trx
            .insertInto('product_units')
            .values(
              packs.map((u) => ({
                id: u.id,
                organization_id: auth.organizationId,
                product_id: id,
                name: u.name.trim(),
                factor: u.factor,
                barcode: clean(u.barcode),
                selling_price_kobo: u.sellingPriceMinor ?? null,
                wholesale_price_kobo: u.wholesalePriceMinor ?? null,
              })),
            )
            .execute();
          const purchase = packs.find((u) => u.isPurchaseUnit);
          const display = packs.find((u) => u.isDisplayUnit);
          if (purchase || display) {
            await trx
              .updateTable('products')
              .set({ purchase_unit_id: purchase?.id ?? null, display_unit_id: display?.id ?? null })
              .where('id', '=', id)
              .execute();
          }
        }

        await this.events.record(trx, {
          type: EventTypes.ProductCreated,
          aggregateType: 'product',
          aggregateId: id,
          payload: { after: snapshot(product) },
        });

        if (dto.openingStock?.length) {
          await this.ledger.record(
            trx,
            dto.openingStock.map((o) => ({
              productId: id,
              locationId: o.locationId,
              type: 'opening' as const,
              quantityDelta: o.quantity,
              unitCostMinor: dto.costPriceMinor ?? null,
              lot: { batchNumber: o.batchNumber ?? null, expiryDate: o.expiryDate ?? null },
            })),
            { organizationId: auth.organizationId, actorId: auth.userId, batchId: uuidv7() },
          );
        }

        return this.detail(trx, auth, id);
      }),
    );
  }

  async update(auth: AuthContext, id: string, dto: UpdateProductDto): Promise<ProductDetailDto> {
    return this.withFriendlyErrors(() =>
      this.tenantDb.transaction(async (trx) => {
        const current = await trx.selectFrom('products').selectAll().where('id', '=', id).forUpdate().executeTakeFirst();
        if (!current) throw new NotFoundException('Product not found');
        for (const unitId of [dto.purchaseUnitId, dto.displayUnitId]) {
          if (!unitId) continue;
          const unit = await trx.selectFrom('product_units').select('product_id').where('id', '=', unitId).executeTakeFirst();
          if (unit?.product_id !== id) throw new BadRequestException("That pack size doesn't belong to this product");
        }
        if (dto.tracksBatches === true && !(dto.tracksStock ?? current.tracks_stock)) {
          throw new BadRequestException('Only items that track stock can track batches');
        }

        const changes: Partial<ProductRow> = {};
        const before: Record<string, JsonValue> = {};
        const after: Record<string, JsonValue> = {};

        for (const [dtoKey, column] of TRACKED_FIELDS) {
          const raw = dto[dtoKey];
          if (raw === undefined) continue;
          const next = typeof raw === 'string' ? (column === 'name' ? raw.trim() : clean(raw)) : raw;
          if (next === current[column]) continue;
          (changes as Record<string, unknown>)[column] = next;
          before[dtoKey] = current[column] as JsonValue;
          after[dtoKey] = next as JsonValue;
        }

        if (Object.keys(changes).length > 0) {
          await trx.updateTable('products').set(changes).where('id', '=', id).execute();
          // Price changes land in the audit log with who, when, from and to.
          await this.events.record(trx, {
            type: EventTypes.ProductUpdated,
            aggregateType: 'product',
            aggregateId: id,
            payload: { before, after },
          });
        }

        return this.detail(trx, auth, id);
      }),
    );
  }

  /** POS-01: search, scan or browse. */
  async list(auth: AuthContext, query: ListProductsQueryDto): Promise<ProductPageDto> {
    const limit = query.limit ?? 100;
    const cursor = query.cursor ? decodeCursor(query.cursor, 2) : null;
    const search = query.search?.trim();
    const pattern = search ? `%${likeEscape(search)}%` : null;

    return this.tenantDb.transaction(async (trx) => {
      const rows = await trx
        .selectFrom('products')
        .selectAll()
        .$if(query.includeInactive !== 'true', (qb) => qb.where('is_active', '=', true))
        .$if(!!query.barcode, (qb) =>
          qb.where((eb) =>
            eb.or([
              eb('barcode', '=', query.barcode!.trim()),
              eb('id', 'in', eb.selectFrom('product_units').select('product_id').where('barcode', '=', query.barcode!.trim()).where('is_active', '=', true)),
            ]),
          ),
        )
        .$if(!!query.category, (qb) => qb.where('category', '=', query.category!))
        .$if(pattern !== null, (qb) =>
          qb.where((eb) => eb.or([eb('name', 'ilike', pattern!), eb('sku', 'ilike', pattern!), eb('barcode', '=', search!)])),
        )
        .$if(cursor !== null, (qb) => qb.where((eb) => eb(eb.refTuple('name', 'id'), '>', eb.tuple(cursor![0]!, cursor![1]!))))
        .orderBy('name')
        .orderBy('id')
        .limit(limit + 1)
        .execute();

      const page = rows.slice(0, limit);
      const stock = query.locationId ? await this.stockAt(trx, query.locationId, page.map((p) => p.id)) : null;
      const last = page[page.length - 1];

      const packs = await this.packsFor(trx, page.map((p) => p.id));
      const scanned = query.barcode ? packs.find((u) => u.barcode === query.barcode!.trim()) : undefined;
      return {
        items: page.map((p) => ({
          ...toDto(p, auth, stock ? (p.tracks_stock ? (stock.get(p.id) ?? 0) : null) : null, packs.filter((u) => u.product_id === p.id)),
          ...(scanned?.product_id === p.id ? { scannedPackSizeId: scanned.id } : {}),
        })),
        nextCursor: rows.length > limit && last ? encodeCursor([last.name, last.id]) : null,
      };
    });
  }

  async get(auth: AuthContext, id: string): Promise<ProductDetailDto> {
    return this.tenantDb.transaction((trx) => this.detail(trx, auth, id));
  }

  async categories(): Promise<string[]> {
    const rows = await this.tenantDb.transaction((trx) =>
      trx
        .selectFrom('products')
        .select('category')
        .distinct()
        .where('category', 'is not', null)
        .where('is_active', '=', true)
        .orderBy('category')
        .execute(),
    );
    return rows.map((r) => r.category!);
  }

  private async detail(trx: Trx, auth: AuthContext, id: string): Promise<ProductDetailDto> {
    const product = await trx.selectFrom('products').selectAll().where('id', '=', id).executeTakeFirst();
    if (!product) throw new NotFoundException('Product not found');

    const stockByLocation = product.tracks_stock
      ? await trx
          .selectFrom('locations as l')
          .leftJoin('stock_levels as s', (join) => join.onRef('s.location_id', '=', 'l.id').on('s.product_id', '=', id))
          .select(['l.id as locationId', 'l.name as locationName', 's.quantity'])
          .where('l.is_active', '=', true)
          .orderBy('l.created_at')
          .execute()
      : [];

    return {
      ...toDto(product, auth, null, await this.packsFor(trx, [id])),
      stockByLocation: stockByLocation.map((s) => ({ locationId: s.locationId, locationName: s.locationName, quantity: s.quantity ?? 0 })),
    };
  }

  // ─── Pack sizes ─────────────────────────────────────────────────────────────────

  async addPackSize(auth: AuthContext, productId: string, dto: PackSizeInputDto): Promise<ProductDetailDto> {
    return this.withFriendlyErrors(() =>
      this.tenantDb.transaction(async (trx) => {
        const product = await trx.selectFrom('products').select(['id', 'name']).where('id', '=', productId).executeTakeFirst();
        if (!product) throw new NotFoundException('Product not found');
        const id = uuidv7();
        await trx
          .insertInto('product_units')
          .values({
            id,
            organization_id: auth.organizationId,
            product_id: productId,
            name: dto.name.trim(),
            factor: dto.factor,
            barcode: clean(dto.barcode),
            selling_price_kobo: dto.sellingPriceMinor ?? null,
            wholesale_price_kobo: dto.wholesalePriceMinor ?? null,
          })
          .execute();
        if (dto.isPurchaseUnit || dto.isDisplayUnit) {
          await trx
            .updateTable('products')
            .set({ ...(dto.isPurchaseUnit ? { purchase_unit_id: id } : {}), ...(dto.isDisplayUnit ? { display_unit_id: id } : {}) })
            .where('id', '=', productId)
            .execute();
        }
        await this.events.record(trx, {
          type: EventTypes.ProductUpdated,
          aggregateType: 'product',
          aggregateId: productId,
          payload: { before: {}, after: { packSize: `${dto.name.trim()} = ${dto.factor}`, packPriceMinor: dto.sellingPriceMinor ?? null } },
        });
        return this.detail(trx, auth, productId);
      }),
    );
  }

  async updatePackSize(auth: AuthContext, productId: string, unitId: string, dto: UpdatePackSizeDto): Promise<ProductDetailDto> {
    return this.withFriendlyErrors(() =>
      this.tenantDb.transaction(async (trx) => {
        const unit = await trx.selectFrom('product_units').selectAll().where('id', '=', unitId).where('product_id', '=', productId).executeTakeFirst();
        if (!unit) throw new NotFoundException('Pack size not found');
        const changes = {
          ...(dto.name !== undefined ? { name: dto.name.trim() } : {}),
          ...(dto.barcode !== undefined ? { barcode: clean(dto.barcode) } : {}),
          ...(dto.sellingPriceMinor !== undefined ? { selling_price_kobo: dto.sellingPriceMinor } : {}),
          ...(dto.wholesalePriceMinor !== undefined ? { wholesale_price_kobo: dto.wholesalePriceMinor } : {}),
          ...(dto.isActive !== undefined ? { is_active: dto.isActive } : {}),
        };
        if (Object.keys(changes).length) {
          await trx.updateTable('product_units').set(changes).where('id', '=', unitId).execute();
          await this.events.record(trx, {
            type: EventTypes.ProductUpdated,
            aggregateType: 'product',
            aggregateId: productId,
            payload: {
              before: { packSize: unit.name, packPriceMinor: unit.selling_price_kobo, packActive: unit.is_active },
              after: { packSize: changes.name ?? unit.name, packPriceMinor: changes.selling_price_kobo ?? unit.selling_price_kobo, packActive: changes.is_active ?? unit.is_active },
            },
          });
        }
        return this.detail(trx, auth, productId);
      }),
    );
  }

  private async packsFor(trx: Trx, productIds: string[]): Promise<PackRow[]> {
    if (productIds.length === 0) return [];
    return trx.selectFrom('product_units').selectAll().where('product_id', 'in', productIds).orderBy('factor').execute();
  }

  private async stockAt(trx: Trx, locationId: string, productIds: string[]): Promise<Map<string, number>> {
    if (productIds.length === 0) return new Map();
    const levels = await trx
      .selectFrom('stock_levels')
      .select(['product_id', 'quantity'])
      .where('location_id', '=', locationId)
      .where('product_id', 'in', productIds)
      .execute();
    return new Map(levels.map((l) => [l.product_id, l.quantity]));
  }

  private async withFriendlyErrors<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      const code = pgErrorCode(err);
      if (code === PG_UNIQUE_VIOLATION) {
        const constraint = (err as { constraint?: string }).constraint ?? '';
        throw new ConflictException(UNIQUE_MESSAGES[constraint] ?? 'This product conflicts with an existing one');
      }
      if (code === PG_FOREIGN_KEY_VIOLATION) throw new BadRequestException('Unknown location');
      throw err;
    }
  }
}

function clean(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function toDto(p: ProductRow, auth: AuthContext, stockQuantity: number | null, packs: PackRow[]): ProductDto {
  return {
    id: p.id,
    name: p.name,
    sku: p.sku,
    barcode: p.barcode,
    category: p.category,
    unit: p.unit,
    sellingPriceMinor: p.selling_price_kobo,
    wholesalePriceMinor: p.wholesale_price_kobo,
    costPriceMinor: auth.permissions.has('costs.view') ? p.cost_price_kobo : null,
    tracksStock: p.tracks_stock,
    reorderLevel: p.reorder_level,
    isActive: p.is_active,
    createdAt: p.created_at,
    updatedAt: p.updated_at,
    stockQuantity,
    itemType: p.item_type,
    isSellable: p.is_sellable,
    isPurchasable: p.is_purchasable,
    tracksBatches: p.tracks_batches,
    expiryWarningDays: p.expiry_warning_days,
    averageCostMinor: auth.permissions.has('costs.view') ? Math.round(Number(p.average_cost) * 100) / 100 : null,
    packSizes: packs.map((u) => ({
      id: u.id,
      name: u.name,
      factor: u.factor,
      barcode: u.barcode,
      sellingPriceMinor: u.selling_price_kobo,
      wholesalePriceMinor: u.wholesale_price_kobo,
      isActive: u.is_active,
    })),
    purchaseUnitId: p.purchase_unit_id,
    displayUnitId: p.display_unit_id,
  };
}

type PackRow = Selectable<ProductUnitsTable>;

function snapshot(p: ProductRow): { [key: string]: JsonValue } {
  return {
    name: p.name,
    sku: p.sku,
    barcode: p.barcode,
    category: p.category,
    unit: p.unit,
    sellingPriceMinor: p.selling_price_kobo,
    wholesalePriceMinor: p.wholesale_price_kobo,
    costPriceMinor: p.cost_price_kobo,
    tracksStock: p.tracks_stock,
    reorderLevel: p.reorder_level,
  };
}
