import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { sql, Transaction } from 'kysely';
import type { AuthContext } from '../../auth/auth.types';
import { ManagerApproval } from '../../auth/manager-approval.service';
import { PG_UNIQUE_VIOLATION, pgErrorCode } from '../../common/db/pg-errors';
import { uuidv7 } from '../../common/ids/uuidv7';
import { formatMoney } from '../../common/money';
import { decodeCursor, encodeCursor } from '../../common/pagination';
import type { DB } from '../../database/database.types';
import { TenantDatabase } from '../../database/tenant-database.service';
import { EventPublisher } from '../../events/event-publisher.service';
import { EventTypes } from '../../events/event-types';
import { WalletLedger } from '../customers/wallet-ledger.service';
import { DeliveryQueue } from '../deliveries/delivery-queue.service';
import { OrgPolicies } from '../settings/org-policies.service';
import { splitCost } from '../inventory/lots';
import { activeTaxDefs } from '../settings/taxes.service';
import { computeTaxes } from '../settings/taxes';
import { addDays, localParts } from '../../jobs/local-time';
import { PermissionsCache } from '../../auth/permissions-cache.service';
import { approvalRequired, ApprovalPolicy } from '../approvals/approval-policy.service';
import { canApprove, needsApproval, type ApprovalAction } from '../approvals/approval-rules';
import { StockLedger } from '../inventory/stock-ledger.service';
import { RegisterSessionsService } from '../registers/register-sessions.service';
import type { CreateSaleDto, ListSalesQueryDto, ManualRefundDto, SaleDto, SalePageDto, VoidSaleDto, VoidSaleResultDto } from './dto/sales.dto';
import { decideCredit, planPayments, PricedProduct, priceSale, PricingError } from './pricing';

type Trx = Transaction<DB>;

/** Online sales may be a little late; offline sales can arrive days later from a till without signal. */
const MAX_BACKDATE_MS = 72 * 3_600_000;
const MAX_OFFLINE_BACKDATE_MS = 30 * 86_400_000;

/**
 * Offline sales already happened: the customer left with the goods. Instead of refusing what
 * no longer fits (a changed price, a wallet spent elsewhere, a limit exceeded, a discount
 * approved at the till), the server records the sale as it happened and adds a flag for the
 * owner to review. `flags` is filled in by create().
 */
export interface OfflineSaleOptions {
  /** The session the till recorded the sale in: it must be the cashier's open session. */
  registerSessionId: string;
  /** Manager who approved at the till (PIN checked locally). Honoured only if they are an owner/manager. */
  approvedById: string | null;
  flags: string[];
  /** Tax the till actually charged, per tax. Honoured (and flagged if it differs from the settings). */
  taxLines?: { taxId: string; taxMinor: number }[];
}

export interface SaleCreateOptions {
  offline?: OfflineSaleOptions;
}
const MAX_CLOCK_SKEW_MS = 5 * 60_000;


@Injectable()
export class SalesService {
  constructor(
    private readonly tenantDb: TenantDatabase,
    private readonly registers: RegisterSessionsService,
    private readonly stock: StockLedger,
    private readonly wallets: WalletLedger,
    private readonly managerApproval: ManagerApproval,
    private readonly events: EventPublisher,
    private readonly deliveries: DeliveryQueue,
    private readonly policies: OrgPolicies,
    private readonly access: PermissionsCache,
    private readonly approvals: ApprovalPolicy,
  ) {}

  async create(auth: AuthContext, dto: CreateSaleDto, options: SaleCreateOptions = {}): Promise<SaleDto> {
    const offline = options.offline;
    const needsFulfilment = dto.orderType === 'delivery' || dto.orderType === 'pre_order';
    const fulfilment = needsFulfilment ? (dto.orderType === 'delivery' ? 'delivery' : (dto.delivery?.fulfilment ?? 'delivery')) : null;
    if (dto.orderType === 'delivery' && dto.delivery?.fulfilment === 'pickup') {
      throw new BadRequestException('A delivery order is delivered. For a customer who will collect, use a pre-order with fulfilment "pickup".');
    }
    if (needsFulfilment && !dto.delivery) throw new BadRequestException('Delivery orders and pre-orders need a date (and an address unless picked up)');
    if (!needsFulfilment && dto.payments.some((p) => p.method === 'pay_on_delivery')) {
      throw new BadRequestException('Pay on delivery is only for delivery orders and pre-orders');
    }
    const occurredAt = resolveOccurredAt(dto.occurredAt, offline ? MAX_OFFLINE_BACKDATE_MS : MAX_BACKDATE_MS);


    try {
      return await this.tenantDb.transaction(async (trx) => {
        if (dto.id) {
          const existing = await trx.selectFrom('sales').select('id').where('id', '=', dto.id).executeTakeFirst();
          if (existing) return this.detail(trx, auth, existing.id);
        }
        const saleId = dto.id ?? uuidv7();

        const org = await trx
          .selectFrom('organizations')
          .select(['enabled_order_types', 'credit_limit_mode', 'default_credit_limit_kobo', 'currency', 'timezone', 'default_credit_terms_days'])
          .executeTakeFirstOrThrow();
        if (!org.enabled_order_types.includes(dto.orderType)) {
          throw new BadRequestException(`${dto.orderType} orders are not enabled for this business`);
        }

        // REG-02: no sale without the cashier's own open register session.
        const session = await this.registers.requireOpenSession(trx, auth.userId);
        if (offline && session.id !== offline.registerSessionId) {
          throw new HttpException(
            {
              statusCode: HttpStatus.CONFLICT,
              error: 'SESSION_MISMATCH',
              message: 'This sale was recorded in a register session that is no longer the cashier\'s open session.',
            },
            HttpStatus.CONFLICT,
          );
        }

        // ── Business settings (Organization Settings) ─────────────────────────
        // Online, a sale that breaks a setting is refused. Offline, it already happened:
        // it is recorded and flagged for the owner instead.
        const policy = await this.policies.get(auth.organizationId);
        const breaks = (message: string, flag: string) => {
          if (offline) {
            if (!offline.flags.includes(flag)) offline.flags.push(flag);
          } else {
            throw new BadRequestException(message);
          }
        };
        for (const p of dto.payments) {
          if (!policy.paymentMethods.has(p.method)) breaks(`${p.method.replace(/_/g, ' ')} payments are switched off for this business`, 'payment_method_disabled');
        }
        if (dto.payments.some((p) => p.method === 'wallet') && !policy.modules.has('customers')) breaks('Customer wallets are switched off', 'module_disabled');
        if ((dto.orderType === 'credit' || dto.payments.some((p) => p.method === 'credit')) && !policy.modules.has('credit')) breaks('Credit is switched off', 'module_disabled');
        if (needsFulfilment && !policy.modules.has('deliveries')) breaks('Deliveries and pre-orders are switched off', 'module_disabled');
        if (policy.required.customerOnEverySale && !dto.customerId) breaks('This business requires a customer on every sale', 'missing_customer');

        // ── Customer ──────────────────────────────────────────────────────────
        const usesCustomerMoney = dto.payments.some((p) => p.method === 'wallet' || p.method === 'credit');
        if ((dto.orderType === 'credit' || usesCustomerMoney) && !dto.customerId) {
          throw new BadRequestException('Attach a customer for credit orders and for wallet or credit payments');
        }
        const customer = dto.customerId
          ? await trx
              .selectFrom('customers')
              .select(['id', 'name', 'is_active', 'credit_limit_kobo', 'credit_terms_days'])
              .where('id', '=', dto.customerId)
              .forUpdate() // serializes credit checks for this customer across tills
              .executeTakeFirst()
          : undefined;
        if (dto.customerId && !customer) throw new NotFoundException('Customer not found');
        if (customer && !customer.is_active) throw new BadRequestException('This customer has been deactivated');

        // ── Delivery ──────────────────────────────────────────────────────────
        if (dto.delivery?.driverId) {
          const driver = await trx
            .selectFrom('users')
            .select('id')
            .where('id', '=', dto.delivery.driverId)
            .where('is_active', '=', true)
            .executeTakeFirst();
          if (!driver) throw new BadRequestException('Unknown driver');
        }

        // ── Price (server-side, always from current product prices) ──────────
        const productIds = [...new Set(dto.items.map((i) => i.productId))];
        const productRows = await trx
          .selectFrom('products')
          .select(['id', 'name', 'unit', 'category', 'selling_price_kobo', 'wholesale_price_kobo', 'cost_price_kobo', 'average_cost', 'tracks_stock', 'is_active', 'is_sellable'])
          .where('id', 'in', productIds)
          .execute();
        const inactive = productRows.find((p) => !p.is_active);
        if (inactive) throw new BadRequestException(`${inactive.name} is no longer sold`);
        const notForSale = productRows.find((p) => !p.is_sellable);
        if (notForSale && !offline) throw new BadRequestException(`${notForSale.name} isn't sold at the till`);

        // Base units, plus any pack sizes being sold ("product:unit" keys).
        const catalog = new Map<string, PricedProduct>(
          productRows.map((p) => [
            p.id,
            { id: p.id, name: p.name, unit: p.unit, sellingPriceMinor: p.selling_price_kobo, wholesalePriceMinor: p.wholesale_price_kobo },
          ]),
        );
        const unitIds = [...new Set(dto.items.map((i) => i.unitId).filter((u): u is string => !!u))];
        const packs = unitIds.length
          ? await trx.selectFrom('product_units').selectAll().where('id', 'in', unitIds).where('is_active', '=', true).execute()
          : [];
        const factorOf = new Map<string, number>();
        for (const u of packs) {
          if (u.selling_price_kobo === null) continue; // not sold in this size
          catalog.set(`${u.product_id}:${u.id}`, {
            id: u.product_id,
            name: productRows.find((p) => p.id === u.product_id)?.name ?? '',
            unit: u.name,
            sellingPriceMinor: u.selling_price_kobo,
            wholesalePriceMinor: u.wholesale_price_kobo,
          });
          factorOf.set(u.id, u.factor);
        }
        const lines = dto.items.map((i) => ({
          productId: i.productId,
          unitKey: i.unitId ? `${i.productId}:${i.unitId}` : undefined,
          quantity: i.quantity,
          discountMinor: i.discountMinor,
          unitPriceMinor: offline ? (i as { unitPriceMinor?: number }).unitPriceMinor : undefined,
        }));
        const priced = priceSale(lines, catalog, dto.orderType);
        const priceMismatches = priced.lines
          .filter((l) => l.unitPriceMinor !== l.catalogPriceMinor)
          .map((l) => ({ productId: l.productId, chargedMinor: l.unitPriceMinor, catalogMinor: l.catalogPriceMinor }));
        if (offline && priceMismatches.length > 0) offline.flags.push('price_differs_from_catalogue');

        // ── Tax (Settings > Taxes), on each line after its discount ────────────
        const categoryOf = new Map(productRows.map((p) => [p.id, p.category]));
        const taxDefs = await activeTaxDefs(trx);
        let taxes = computeTaxes(
          priced.lines.map((l) => ({ productId: l.productId, category: categoryOf.get(l.productId) ?? null, quantity: l.quantity, netMinor: l.lineTotalMinor })),
          taxDefs,
        );
        if (offline?.taxLines) {
          // The till already charged these: honour them, flag if they differ from the settings.
          const known = new Map(taxDefs.map((t) => [t.id, t]));
          const charged = offline.taxLines.filter((t) => known.has(t.taxId) && t.taxMinor >= 0);
          const lines = charged.map((c) => {
            const def = known.get(c.taxId)!;
            const computed = taxes.lines.find((l) => l.taxId === c.taxId);
            return { ...(computed ?? { taxId: def.id, name: def.name, rateType: def.rateType, rateBps: def.rateBps, amountMinor: def.amountMinor, application: def.application, taxableMinor: 0 }), taxMinor: c.taxMinor };
          });
          const differs = charged.length !== offline.taxLines.length || JSON.stringify(lines.map((l) => [l.taxId, l.taxMinor]).sort()) !== JSON.stringify(taxes.lines.map((l) => [l.taxId, l.taxMinor]).sort());
          if (differs) offline.flags.push('tax_differs_from_settings');
          taxes = {
            lines,
            addedMinor: lines.filter((l) => l.application === 'exclusive').reduce((s, l) => s + l.taxMinor, 0),
            includedMinor: lines.filter((l) => l.application === 'inclusive').reduce((s, l) => s + l.taxMinor, 0),
          };
        }
        const totalMinor = priced.totalMinor + taxes.addedMinor;

        // Offline: the wallet may have been spent on another till meanwhile. Charge what is
        // there and move the rest to the customer's debt rather than undoing a finished sale.
        let payments = [...dto.payments];
        const walletPayment = payments.find((p) => p.method === 'wallet');
        if (offline && customer && walletPayment) {
          const available = await this.wallets.balance(trx, customer.id);
          if (available < walletPayment.amountMinor) {
            const shortfall = walletPayment.amountMinor - available;
            payments = payments.filter((p) => p !== walletPayment);
            if (available > 0) payments.push({ ...walletPayment, amountMinor: available });
            const credit = payments.find((p) => p.method === 'credit');
            payments = credit
              ? payments.map((p) => (p === credit ? { ...p, amountMinor: p.amountMinor + shortfall } : p))
              : [...payments, { method: 'credit' as const, amountMinor: shortfall }];
            offline.flags.push('wallet_shortfall_moved_to_credit');
          }
        }
        const plan = planPayments(totalMinor, payments, org.currency);

        // ── Approvals (Settings > Approval rules) ─────────────────────────────
        const approvalReasons: ApprovalAction[] = [];
        let creditDetail: { limitMinor: number; projectedMinor: number } | null = null;

        if (priced.discountMinor > 0 && policy.required.noteOnDiscount && !dto.note?.trim()) {
          breaks('Add a note saying why this discount was given', 'discount_without_note');
        }
        const discountPercent = priced.subtotalMinor > 0 ? (priced.discountMinor / priced.subtotalMinor) * 100 : 0;
        if (priced.discountMinor > 0 && needsApproval(auth.permissions, 'discount', policy.approvalRules, { percent: discountPercent })) {
          approvalReasons.push('discount');
        }
        const costOf = new Map(productRows.map((p) => [p.id, p.cost_price_kobo]));
        const belowCost = priced.lines.some((l) => {
          const cost = costOf.get(l.productId) ?? 0;
          return cost > 0 && l.lineTotalMinor < cost * l.quantity;
        });
        if (belowCost && needsApproval(auth.permissions, 'below_cost', policy.approvalRules)) approvalReasons.push('below_cost');

        if (plan.creditMinor > 0 && customer) {
          const outstanding = await this.outstandingDebt(trx, customer.id);
          const decision = decideCredit(
            outstanding,
            plan.creditMinor,
            customer.credit_limit_kobo ?? org.default_credit_limit_kobo,
            org.credit_limit_mode,
          );
          if (decision.outcome === 'blocked' && offline) {
            creditDetail = { limitMinor: decision.limitMinor, projectedMinor: decision.projectedMinor };
            offline.flags.push('credit_limit_exceeded');
          } else if (decision.outcome === 'blocked') {
            throw new HttpException(
              {
                statusCode: HttpStatus.CONFLICT,
                error: 'CREDIT_LIMIT_EXCEEDED',
                message: `${customer.name} would owe ${formatMoney(decision.projectedMinor, org.currency)}, over their ${formatMoney(decision.limitMinor, org.currency)} limit`,
                limitMinor: decision.limitMinor,
                projectedMinor: decision.projectedMinor,
                outstandingMinor: outstanding,
              },
              HttpStatus.CONFLICT,
            );
          }
          if (decision.outcome === 'needs_approval') {
            creditDetail = { limitMinor: decision.limitMinor, projectedMinor: decision.projectedMinor };
            if (needsApproval(auth.permissions, 'credit_over_limit', policy.approvalRules)) approvalReasons.push('credit_over_limit');
          }
        }

        // Offline: the approval was given at the till. Honour it only if that person may approve all of it.
        let offlineApprover: string | null = null;
        if (offline?.approvedById && approvalReasons.length > 0) {
          const claimed = await this.access.forUser(auth.organizationId, offline.approvedById);
          if (claimed?.isActive && approvalReasons.every((r) => canApprove(claimed.permissions, r))) offlineApprover = offline.approvedById;
        }
        if (offline && !offlineApprover) {
          for (const reason of approvalReasons) offline.flags.push(`unapproved_${reason}`);
        }

        // Online: verified now, in its own committed transaction, so wrong PINs count toward the lockout.
        let approverId: string | null = null;
        if (!offline && approvalReasons.length > 0) {
          if (!dto.managerApproval) throw approvalRequired(approvalReasons, creditDetail ?? {});
          approverId = (await this.managerApproval.verify(auth, dto.managerApproval, approvalReasons)).approverId;
        }
        const approvedBy =
          approvalReasons.length > 0 ? (offline ? offlineApprover : approverId) : creditDetail ? auth.userId : null;
        const recordedReasons: string[] = approvalReasons.length > 0 ? approvalReasons : creditDetail ? ['credit_over_limit'] : [];

        // ── Record the sale ───────────────────────────────────────────────────
        const number = await this.nextNumber(trx, auth.organizationId, 'sale');
        // POS-04: stock leaves the shelf in the same transaction as the sale, from the lots
        // the costing rules pick (first-to-expire for batch-tracked items).
        const productById = new Map(productRows.map((p) => [p.id, p]));
        const baseQty = (l: (typeof priced.lines)[number]) => l.quantity * (factorOf.get(dto.items[l.lineNo - 1]!.unitId ?? '') ?? 1);
        const lineCost = new Map<number, number>();
        const stockLines = priced.lines.filter((l) => productById.get(l.productId)!.tracks_stock);
        if (stockLines.length > 0) {
          const results = await this.stock.record(
            trx,
            stockLines.map((l) => ({
              productId: l.productId,
              locationId: session.location_id,
              type: 'sale' as const,
              quantityDelta: -baseQty(l),
              lotId: dto.items[l.lineNo - 1]!.batchId ?? null,
              referenceType: 'sale',
              referenceId: saleId,
            })),
            { organizationId: auth.organizationId, actorId: auth.userId, batchId: saleId, allowNegative: true, acceptExpired: !!offline },
          );
          if (offline && results.some((r) => r.usedExpired)) offline.flags.push('sold_expired_stock');
          // Lines of the same product share its cost in proportion to quantity.
          const costByProduct = new Map<string, number>();
          for (const r of results) costByProduct.set(r.productId, (costByProduct.get(r.productId) ?? 0) + r.costMinor);
          for (const [productId, total] of costByProduct) {
            const group = stockLines.filter((l) => l.productId === productId);
            splitCost(total, group.map(baseQty)).forEach((c, k) => lineCost.set(group[k]!.lineNo, c));
          }
        }
        // Items without stock (services) cost what the item says, if anything.
        for (const l of priced.lines) {
          if (lineCost.has(l.lineNo)) continue;
          const p = productById.get(l.productId)!;
          lineCost.set(l.lineNo, Math.round((Number(p.average_cost) || p.cost_price_kobo) * baseQty(l)));
        }

        const saleCost = [...lineCost.values()].reduce((a, b) => a + b, 0);

        await trx
          .insertInto('sales')
          .values({
            id: saleId,
            organization_id: auth.organizationId,
            number,
            location_id: session.location_id,
            register_id: session.register_id,
            register_session_id: session.id,
            cashier_id: auth.userId,
            customer_id: customer?.id ?? null,
            order_type: dto.orderType,
            subtotal_kobo: priced.subtotalMinor,
            discount_kobo: priced.discountMinor,
            total_kobo: totalMinor,
            tax_kobo: taxes.addedMinor,
            tax_included_kobo: taxes.includedMinor,
            cost_kobo: saleCost,
            paid_kobo: plan.paidMinor,
            credit_kobo: plan.creditMinor,
            change_kobo: plan.changeMinor,
            cod_kobo: plan.codMinor,
            fulfilment,
            delivery_address: fulfilment === 'delivery' ? (dto.delivery?.address?.trim() ?? null) : null,
            delivery_date: dto.delivery?.date ?? null,
            delivery_driver_id: fulfilment === 'delivery' ? (dto.delivery?.driverId ?? null) : null,
            note: dto.note?.trim() || null,
            approved_by: approvedBy,
            approval_reasons: recordedReasons.length > 0 ? recordedReasons : null,
            occurred_at: occurredAt,
          })
          .execute();

        await trx
          .insertInto('sale_items')
          .values(
            priced.lines.map((l) => ({
              id: uuidv7(),
              organization_id: auth.organizationId,
              sale_id: saleId,
              line_no: l.lineNo,
              product_id: l.productId,
              product_name: l.productName,
              unit: l.unit,
              quantity: l.quantity,
              unit_price_kobo: l.unitPriceMinor,
              discount_kobo: l.discountMinor,
              line_total_kobo: l.lineTotalMinor,
              product_unit_id: dto.items[l.lineNo - 1]!.unitId ?? null,
              unit_factor: factorOf.get(dto.items[l.lineNo - 1]!.unitId ?? '') ?? 1,
              cost_kobo: lineCost.get(l.lineNo) ?? 0,
            })),
          )
          .execute();
        if (taxes.lines.length > 0) {
          await trx
            .insertInto('sale_taxes')
            .values(
              taxes.lines.map((t) => ({
                id: uuidv7(),
                organization_id: auth.organizationId,
                sale_id: saleId,
                tax_id: t.taxId,
                name: t.name,
                rate_type: t.rateType,
                rate_bps: t.rateBps,
                amount_kobo: t.amountMinor,
                application: t.application,
                taxable_kobo: t.taxableMinor,
                tax_kobo: t.taxMinor,
              })),
            )
            .execute();
        }

        // DEBT-01: the credit portion becomes a debt on the customer's account, due per their terms.
        const debtId = plan.creditMinor > 0 ? uuidv7() : null;
        const termsDays = customer?.credit_terms_days ?? org.default_credit_terms_days;
        const dueDate = debtId && termsDays !== null ? addDays(localParts(occurredAt, org.timezone).date, termsDays) : null;
        if (debtId && customer) {
          await trx
            .insertInto('debt_records')
            .values({ id: debtId, organization_id: auth.organizationId, customer_id: customer.id, sale_id: saleId, amount_kobo: plan.creditMinor, due_date: dueDate })
            .execute();
        }

        // WAL-02: the wallet portion leaves the wallet (the database refuses to overdraw it).
        const walletTxnId = plan.walletMinor > 0 ? uuidv7() : null;
        let walletBalanceAfter: number | null = null;
        if (walletTxnId && customer) {
          walletBalanceAfter = (
            await this.wallets.record(trx, {
              id: walletTxnId,
              organizationId: auth.organizationId,
              customerId: customer.id,
              type: 'payment',
              amountMinor: -plan.walletMinor,
              actorId: auth.userId,
              referenceType: 'sale',
              referenceId: saleId,
            })
          ).balanceAfterMinor;
        }

        // Cash goes into the till, so EOD expects it.
        if (plan.cashMinor > 0) {
          await this.registers.recordCashInOpenSession(trx, auth, {
            kind: 'cash_sale',
            amountMinor: plan.cashMinor,
            referenceType: 'sale',
            referenceId: saleId,
            action: 'making sales',
          });
        }

        if (payments.length > 0) {
          await trx
            .insertInto('sale_payments')
            .values(
              payments.map((p) => ({
                id: uuidv7(),
                organization_id: auth.organizationId,
                sale_id: saleId,
                method: p.method,
                amount_kobo: p.amountMinor,
                reference: p.reference?.trim() || null,
                tendered_kobo: p.tenderedMinor ?? null,
                wallet_transaction_id: p.method === 'wallet' ? walletTxnId : null,
                debt_record_id: p.method === 'credit' ? debtId : null,
              })),
            )
            .execute();
        }

        // DEL-01: delivery orders and pre-orders join the fulfilment queue with the sale.
        const queued =
          fulfilment && dto.delivery
            ? await this.deliveries.enqueue(trx, {
                organizationId: auth.organizationId,
                actorId: auth.userId,
                saleId,
                locationId: session.location_id,
                customerId: customer?.id ?? null,
                fulfilment,
                address: fulfilment === 'delivery' ? (dto.delivery.address?.trim() ?? null) : null,
                scheduledDate: dto.delivery.date,
                driverId: fulfilment === 'delivery' ? (dto.delivery.driverId ?? null) : null,
                codMinor: plan.codMinor,
              })
            : null;

        // ── Events ────────────────────────────────────────────────────────────
        const meta = { locationId: session.location_id };
        await this.events.record(trx, {
          ...meta,
          type: EventTypes.SaleCompleted,
          aggregateType: 'sale',
          aggregateId: saleId,
          occurredAt,
          payload: {
            number,
            orderType: dto.orderType,
            customerId: customer?.id ?? null,
            registerSessionId: session.id,
            subtotalMinor: priced.subtotalMinor,
            discountMinor: priced.discountMinor,
            totalMinor,
            taxMinor: taxes.addedMinor,
            taxIncludedMinor: taxes.includedMinor,
            creditMinor: plan.creditMinor,
            items: priced.lines.map((l) => ({ productId: l.productId, quantity: l.quantity, unitPriceMinor: l.unitPriceMinor, lineTotalMinor: l.lineTotalMinor })),
            payments: payments.map((p) => ({ method: p.method, amountMinor: p.amountMinor })),
            delivery: queued && dto.delivery
              ? { deliveryId: queued.deliveryId, fulfilment, date: dto.delivery.date, driverId: dto.delivery.driverId ?? null, codMinor: plan.codMinor }
              : null,
            approvedBy,
            approvalReasons: recordedReasons,
            recordedOffline: Boolean(offline),
          },
        });
        if (offline && offline.flags.length > 0) {
          await this.events.record(trx, {
            ...meta,
            type: EventTypes.SyncFlagged,
            aggregateType: 'sale',
            aggregateId: saleId,
            occurredAt,
            payload: { number, flags: [...offline.flags], priceMismatches, claimedApproverId: offline.approvedById },
          });
        }
        if (debtId && customer) {
          await this.events.record(trx, {
            ...meta,
            type: EventTypes.DebtCreated,
            aggregateType: 'customer',
            aggregateId: customer.id,
            payload: { debtRecordId: debtId, saleId, amountMinor: plan.creditMinor, dueDate },
          });
        }
        if (walletTxnId && customer) {
          await this.events.record(trx, {
            ...meta,
            type: EventTypes.WalletDebited,
            aggregateType: 'customer',
            aggregateId: customer.id,
            payload: { transactionId: walletTxnId, saleId, amountMinor: -plan.walletMinor, after: { balanceMinor: walletBalanceAfter } },
          });
        }
        if (creditDetail && customer) {
          await this.events.record(trx, {
            ...meta,
            type: EventTypes.CreditLimitOverridden,
            aggregateType: 'customer',
            aggregateId: customer.id,
            payload: { saleId, approvedBy, ...creditDetail },
          });
        }

        return this.detail(trx, auth, saleId);
      });
    } catch (err) {
      if (err instanceof PricingError) throw new BadRequestException(err.message);
      if (pgErrorCode(err) === PG_UNIQUE_VIOLATION && dto.id) {
        // Two submissions of the same sale raced; the other one won. Return it.
        return this.get(auth, dto.id);
      }
      throw err;
    }
  }

  /**
   * Reverses a completed sale: stock back on the shelf, wallet refunded, debt cancelled, cash out
   * of the voider's till. Transfers and card payments are listed for manual refund. A sale whose
   * debt has already been partly repaid can't be voided (the repayment would be orphaned).
   */
  async void(auth: AuthContext, saleId: string, dto: VoidSaleDto): Promise<VoidSaleResultDto> {
    // Voids always need someone who holds sales.void and approvals.give, unless that's the caller.
    const approverId = await this.approvals.require(auth, 'void_sale', dto.managerApproval);
    const reason = dto.reason.trim();

    return this.tenantDb.transaction(async (trx) => {
      const sale = await trx.selectFrom('sales').selectAll().where('id', '=', saleId).forUpdate().executeTakeFirst();
      if (!sale) throw new NotFoundException('Sale not found');
      if (sale.status === 'voided') throw new BadRequestException(`Sale #${sale.number} is already voided`);

      // Cancel its delivery (refused if already delivered and paid at the door).
      await this.deliveries.cancelForSale(trx, saleId, { organizationId: auth.organizationId, userId: auth.userId }, reason);

      const payments = await trx.selectFrom('sale_payments').selectAll().where('sale_id', '=', saleId).execute();
      const sum = (method: string) => payments.filter((p) => p.method === method).reduce((t, p) => t + p.amount_kobo, 0);
      const cashMinor = sum('cash');
      const walletMinor = sum('wallet');

      // Credit: cancel the debt, unless the customer has already paid some of it.
      const debt = await trx.selectFrom('debt_records').selectAll().where('sale_id', '=', saleId).forUpdate().executeTakeFirst();
      if (debt && debt.paid_kobo > 0) {
        throw new BadRequestException(
          `Sale #${sale.number} can't be voided: ${debt.paid_kobo} kobo has already been repaid on its debt.`,
        );
      }
      if (debt) {
        await trx.updateTable('debt_records').set({ voided_at: sql`now()` }).where('id', '=', debt.id).execute();
      }

      // Cash comes out of a till, so the voider must be clocked in to hand it back.
      if (cashMinor > 0) {
        await this.registers.recordCashInOpenSession(trx, auth, {
          kind: 'cash_refund',
          amountMinor: -cashMinor,
          referenceType: 'sale_void',
          referenceId: saleId,
          action: 'refunding cash',
        });
      }

      let walletRefundTxn: string | null = null;
      if (walletMinor > 0 && sale.customer_id) {
        walletRefundTxn = uuidv7();
        await this.wallets.record(trx, {
          id: walletRefundTxn,
          organizationId: auth.organizationId,
          customerId: sale.customer_id,
          type: 'refund',
          amountMinor: walletMinor,
          actorId: auth.userId,
          referenceType: 'sale_void',
          referenceId: saleId,
        });
      }

      // Stock back on the shelf, into the very lots the sale took from, at the cost it left at.
      const sold = await trx
        .selectFrom('stock_movements')
        .select(['product_id', 'location_id', 'lot_id', 'quantity_delta', 'cost_kobo'])
        .where('reference_type', '=', 'sale')
        .where('reference_id', '=', saleId)
        .where('type', '=', 'sale')
        .execute();
      if (sold.length > 0) {
        await this.stock.record(
          trx,
          sold.map((m) => ({
            productId: m.product_id,
            locationId: m.location_id,
            type: 'sale_reversal' as const,
            quantityDelta: -m.quantity_delta,
            lotId: m.lot_id,
            unitCostMinor: m.cost_kobo !== null ? m.cost_kobo / -m.quantity_delta : null,
            referenceType: 'sale_void',
            referenceId: saleId,
          })),
          { organizationId: auth.organizationId, actorId: auth.userId, batchId: uuidv7() },
        );
      }

      await trx
        .updateTable('sales')
        .set({ status: 'voided', voided_at: sql`now()`, voided_by: auth.userId, void_reason: reason, void_approved_by: approverId })
        .where('id', '=', saleId)
        .execute();

      const manualRefunds: ManualRefundDto[] = payments
        .filter((p): p is typeof p & { method: 'transfer' | 'card' } => p.method === 'transfer' || p.method === 'card')
        .map((p) => ({ method: p.method, amountMinor: p.amount_kobo, reference: p.reference }));
      const reversed = {
        cashRefundMinor: cashMinor,
        walletRefundMinor: walletMinor,
        debtVoidedMinor: debt?.amount_kobo ?? 0,
        stockLinesRestored: new Set(sold.map((m) => m.product_id)).size,
      };

      await this.events.record(trx, {
        type: EventTypes.SaleVoided,
        aggregateType: 'sale',
        aggregateId: saleId,
        locationId: sale.location_id,
        payload: {
          number: sale.number,
          reason,
          approvedBy: approverId,
          before: { status: 'completed', totalMinor: sale.total_kobo },
          after: { status: 'voided' },
          reversed,
          manualRefunds,
        },
      });
      if (debt && sale.customer_id) {
        await this.events.record(trx, {
          type: EventTypes.DebtVoided,
          aggregateType: 'customer',
          aggregateId: sale.customer_id,
          locationId: sale.location_id,
          payload: { debtRecordId: debt.id, saleId, amountMinor: debt.amount_kobo },
        });
      }
      if (walletRefundTxn && sale.customer_id) {
        await this.events.record(trx, {
          type: EventTypes.WalletRefunded,
          aggregateType: 'customer',
          aggregateId: sale.customer_id,
          locationId: sale.location_id,
          payload: { transactionId: walletRefundTxn, saleId, amountMinor: walletMinor },
        });
      }

      return { sale: await this.detail(trx, null, saleId), reversed, manualRefunds };
    });
  }

  async list(auth: AuthContext, query: ListSalesQueryDto): Promise<SalePageDto> {
    const limit = query.limit ?? 50;
    const cursor = query.cursor ? decodeCursor(query.cursor, 2) : null;
    const ownOnly = !auth.permissions.has('sales.view_all');

    const rows = await this.tenantDb.transaction((trx) =>
      trx
        .selectFrom('sales as s')
        .innerJoin('users as u', 'u.id', 's.cashier_id')
        .leftJoin('customers as c', 'c.id', 's.customer_id')
        .select([
          's.id',
          's.number',
          's.status',
          's.order_type',
          's.total_kobo',
          's.credit_kobo',
          's.cashier_id',
          'u.full_name as cashier_name',
          'c.name as customer_name',
          's.occurred_at',
        ])
        .$if(ownOnly, (qb) => qb.where('s.cashier_id', '=', auth.userId))
        .$if(!ownOnly && !!query.cashierId, (qb) => qb.where('s.cashier_id', '=', query.cashierId!))
        .$if(!!query.customerId, (qb) => qb.where('s.customer_id', '=', query.customerId!))
        .$if(!!query.registerSessionId, (qb) => qb.where('s.register_session_id', '=', query.registerSessionId!))
        .$if(!!query.orderType, (qb) => qb.where('s.order_type', '=', query.orderType!))
        .$if(!!query.status, (qb) => qb.where('s.status', '=', query.status!))
        .$if(!!query.from, (qb) => qb.where('s.occurred_at', '>=', new Date(query.from!)))
        .$if(!!query.to, (qb) => qb.where('s.occurred_at', '<', new Date(query.to!)))
        .$if(cursor !== null, (qb) => qb.where(sql<boolean>`(s.occurred_at, s.id) < (${new Date(cursor![0]!)}, ${cursor![1]!})`))
        .orderBy('s.occurred_at', 'desc')
        .orderBy('s.id', 'desc')
        .limit(limit + 1)
        .execute(),
    );

    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return {
      items: page.map((r) => ({
        id: r.id,
        number: r.number,
        status: r.status,
        orderType: r.order_type,
        totalMinor: r.total_kobo,
        creditMinor: r.credit_kobo,
        cashierId: r.cashier_id,
        cashierName: r.cashier_name,
        customerName: r.customer_name,
        occurredAt: r.occurred_at,
      })),
      nextCursor: rows.length > limit && last ? encodeCursor([last.occurred_at.toISOString(), last.id]) : null,
    };
  }

  async get(auth: AuthContext, id: string): Promise<SaleDto> {
    return this.tenantDb.transaction((trx) => this.detail(trx, auth, id));
  }

  // ─── Internals ─────────────────────────────────────────────────────────────────

  /** viewer null = already authorized elsewhere (e.g. a signed receipt link). */
  async detail(trx: Trx, viewer: AuthContext | null, id: string): Promise<SaleDto> {
    const s = await trx
      .selectFrom('sales as s')
      .innerJoin('users as cashier', 'cashier.id', 's.cashier_id')
      .innerJoin('locations as l', 'l.id', 's.location_id')
      .innerJoin('registers as r', 'r.id', 's.register_id')
      .leftJoin('customers as c', 'c.id', 's.customer_id')
      .leftJoin('deliveries as dl', 'dl.sale_id', 's.id')
      .leftJoin('debt_records as debt', 'debt.sale_id', 's.id')
      .leftJoin('users as driver', 'driver.id', 'dl.driver_id')
      .leftJoin('users as approver', 'approver.id', 's.approved_by')
      .selectAll('s')
      .select([
        'cashier.full_name as cashier_name',
        'l.name as location_name',
        'r.name as register_name',
        'c.name as customer_name',
        'c.phone as customer_phone',
        'driver.full_name as driver_name',
        'dl.id as dl_id',
        'dl.status as dl_status',
        'dl.fulfilment as dl_fulfilment',
        'dl.address as dl_address',
        'dl.scheduled_date as dl_date',
        'dl.driver_id as dl_driver_id',
        'dl.confirmation_code as dl_code',
        'debt.due_date as credit_due_date',
        'approver.full_name as approver_name',
      ])
      .where('s.id', '=', id)
      .executeTakeFirst();
    if (!s || (viewer && !viewer.permissions.has('sales.view_all') && s.cashier_id !== viewer.userId)) throw new NotFoundException('Sale not found');

    const [items, payments, saleTaxes] = await Promise.all([
      trx.selectFrom('sale_items').selectAll().where('sale_id', '=', id).orderBy('line_no').execute(),
      trx.selectFrom('sale_payments').selectAll().where('sale_id', '=', id).orderBy('id').execute(),
      trx.selectFrom('sale_taxes').selectAll().where('sale_id', '=', id).orderBy('name').execute(),
    ]);

    return {
      id: s.id,
      number: s.number,
      status: s.status,
      orderType: s.order_type,
      totalMinor: s.total_kobo,
      creditMinor: s.credit_kobo,
      cashierId: s.cashier_id,
      cashierName: s.cashier_name,
      customerName: s.customer_name,
      occurredAt: s.occurred_at,
      locationId: s.location_id,
      locationName: s.location_name,
      registerId: s.register_id,
      registerName: s.register_name,
      registerSessionId: s.register_session_id,
      customer: s.customer_id && s.customer_name ? { id: s.customer_id, name: s.customer_name, phone: s.customer_phone } : null,
      subtotalMinor: s.subtotal_kobo,
      discountMinor: s.discount_kobo,
      paidMinor: s.paid_kobo,
      // Cost and profit only for roles allowed to see them (null for sales made before costing existed).
      costMinor: viewer?.permissions.has('costs.view') ? s.cost_kobo : null,
      profitMinor:
        viewer?.permissions.has('costs.view') && s.cost_kobo !== null
          ? s.subtotal_kobo - s.discount_kobo - s.tax_included_kobo - s.cost_kobo
          : null,
      taxMinor: s.tax_kobo,
      taxIncludedMinor: s.tax_included_kobo,
      taxes: saleTaxes.map((t) => ({
        taxId: t.tax_id,
        name: t.name,
        rateType: t.rate_type,
        rateBps: t.rate_bps,
        amountMinor: t.amount_kobo,
        application: t.application,
        taxableMinor: t.taxable_kobo,
        taxMinor: t.tax_kobo,
      })),
      creditDueDate: s.credit_due_date,
      changeMinor: s.change_kobo,
      items: items.map((i) => ({
        lineNo: i.line_no,
        productId: i.product_id,
        productName: i.product_name,
        unit: i.unit,
        quantity: i.quantity,
        unitPriceMinor: i.unit_price_kobo,
        discountMinor: i.discount_kobo,
        lineTotalMinor: i.line_total_kobo,
      })),
      payments: payments.map((p) => ({ method: p.method, amountMinor: p.amount_kobo, tenderedMinor: p.tendered_kobo, reference: p.reference })),
      delivery:
        s.dl_id && s.dl_fulfilment && s.dl_status && s.dl_date
          ? {
              deliveryId: s.dl_id,
              fulfilment: s.dl_fulfilment,
              status: s.dl_status,
              address: s.dl_address,
              date: s.dl_date,
              driverId: s.dl_driver_id,
              driverName: s.driver_name,
              codMinor: s.cod_kobo,
              // Hidden from drivers: the customer gives it to them at the door.
              confirmationCode: viewer && viewer.permissions.has('deliveries.drive') && !viewer.permissions.has('deliveries.dispatch') ? null : s.dl_code,
            }
          : null,
      note: s.note,
      approvedById: s.approved_by,
      approvedByName: s.approver_name,
      approvalReasons: s.approval_reasons ?? [],
      createdAt: s.created_at,
      voidedAt: s.voided_at,
      voidReason: s.void_reason,
    };
  }

  private async outstandingDebt(trx: Trx, customerId: string): Promise<number> {
    const row = await trx
      .selectFrom('debt_records')
      .select(sql<number>`coalesce(sum(amount_kobo - paid_kobo), 0)::bigint`.as('outstanding'))
      .where('customer_id', '=', customerId)
      .where('status', '=', 'open')
      .executeTakeFirstOrThrow();
    return Number(row.outstanding);
  }

  /** Gap-free per business. The counter row lock is held until commit, so numbers are never reused. */
  private async nextNumber(trx: Trx, organizationId: string, name: string): Promise<number> {
    const row = await trx
      .insertInto('document_counters')
      .values({ organization_id: organizationId, name, last_value: 1 })
      .onConflict((oc) => oc.columns(['organization_id', 'name']).doUpdateSet({ last_value: sql`document_counters.last_value + 1` }))
      .returning('last_value')
      .executeTakeFirstOrThrow();
    return row.last_value;
  }
}

function resolveOccurredAt(input: string | undefined, maxBackdateMs: number): Date {
  if (!input) return new Date();
  const at = new Date(input);
  const now = Date.now();
  if (at.getTime() > now + MAX_CLOCK_SKEW_MS) throw new BadRequestException('occurredAt is in the future; check the device clock');
  if (at.getTime() < now - maxBackdateMs) {
    throw new BadRequestException(`occurredAt is more than ${Math.round(maxBackdateMs / 3_600_000)} hours ago`);
  }
  return at;
}
