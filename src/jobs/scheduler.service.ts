import { Inject, Injectable, Logger, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Kysely, sql, type Transaction } from 'kysely';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Env } from '../config/env';
import { SYSTEM_DB } from '../database/database.tokens';
import type { DB } from '../database/database.types';
import { TenantDatabase } from '../database/tenant-database.service';
import { DailySummaryService } from '../modules/insights/daily-summary.service';
import { formatDigest } from '../modules/insights/digest-format';
import { ageInDays, bucketFor } from '../modules/debts/aging';
import { formatMoney } from '../common/money';
import { NotificationService } from '../modules/notifications/notification.service';
import { localParts } from './local-time';
import { isPastClosing } from '../modules/settings/hours';

/** Local hour when overdue-debt alerts go out: start of the business day. */
const OVERDUE_ALERT_HOUR = 9;
/** A failed run may be retried after this long. */
const RETRY_AFTER_MS = 10 * 60_000;

interface Org {
  id: string;
  name: string;
  timezone: string;
  currency: string;
  daily_digest_hour: number;
}

/**
 * Runs each business's daily jobs on its own clock. Every run is claimed by inserting a
 * job_runs row, so with several workers each job still runs exactly once per business per day.
 */
@Injectable()
export class Scheduler implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(Scheduler.name);
  private readonly tickMs: number;
  private running = false;
  private loop?: Promise<void>;

  constructor(
    @Inject(SYSTEM_DB) private readonly systemDb: Kysely<DB>,
    private readonly tenantDb: TenantDatabase,
    private readonly summaries: DailySummaryService,
    private readonly notifications: NotificationService,
    config: ConfigService<Env, true>,
  ) {
    this.tickMs = config.get('SCHEDULER_TICK_MS', { infer: true });
  }

  onApplicationBootstrap(): void {
    this.running = true;
    this.loop = this.run();
    this.logger.log('Scheduler started');
  }

  async onApplicationShutdown(): Promise<void> {
    this.running = false;
    await this.loop;
  }

  private async run(): Promise<void> {
    while (this.running) {
      try {
        await this.tick(new Date());
      } catch (err) {
        this.logger.error('Scheduler tick failed', err instanceof Error ? err.stack : String(err));
      }
      await sleep(this.tickMs);
    }
  }

  async tick(now: Date): Promise<void> {
    const orgs = await this.systemDb
      .selectFrom('organizations')
      .select(['id', 'name', 'timezone', 'currency', 'daily_digest_hour'])
      .where('status', '=', 'active')
      .execute();

    for (const org of orgs) {
      const local = localParts(now, org.timezone);
      if (local.hour >= org.daily_digest_hour) {
        await this.runOnce(org, 'daily_digest', local.date, () => this.dailyDigest(org, local.date));
      }
      if (local.hour >= OVERDUE_ALERT_HOUR) {
        await this.runOnce(org, 'debt_overdue', local.date, () => this.overdueDebts(org, local.date, now));
        await this.runOnce(org, 'stock_expiry', local.date, () => this.expiringStock(org, local.date));
      }
      try {
        await this.tillsLeftOpen(org, { weekday: local.weekday, minutes: local.hour * 60 + local.minute });
      } catch (err) {
        this.logger.error(`Open-till check for ${org.name} failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  /**
   * A till still open once its branch's closing time plus the late-closing buffer has passed.
   * Checked every tick; each session alerts once (its id is the notification's source key).
   * Branches without opening hours never alert.
   */
  private async tillsLeftOpen(org: Org, now: { weekday: number; minutes: number }): Promise<void> {
    await this.tenantDb.forOrganization(org.id, async (trx) => {
      const open = await trx
        .selectFrom('register_sessions as s')
        .innerJoin('registers as r', 'r.id', 's.register_id')
        .innerJoin('locations as l', 'l.id', 's.location_id')
        .innerJoin('users as u', 'u.id', 's.user_id')
        .select(['s.id', 's.location_id', 's.opened_at', 'r.name as register_name', 'l.name as branch_name', 'l.late_close_buffer_minutes', 'u.full_name'])
        .where('s.status', '=', 'open')
        .execute();
      if (open.length === 0) return;

      const hours = await trx
        .selectFrom('location_hours')
        .selectAll()
        .where('location_id', 'in', [...new Set(open.map((o) => o.location_id))])
        .execute();
      const recipients = await this.notifications.supervisors(trx);

      for (const session of open) {
        const branchHours = hours
          .filter((h) => h.location_id === session.location_id)
          .map((h) => ({ weekday: h.weekday, opensAt: h.opens_at, closesAt: h.closes_at }));
        if (branchHours.length === 0 || !isPastClosing(now, branchHours, session.late_close_buffer_minutes)) continue;
        await this.notifications.create(trx, {
          organizationId: org.id,
          userIds: recipients,
          draft: {
            kind: 'till_left_open',
            severity: 'warning',
            title: `${session.register_name} is still open at ${session.branch_name}`,
            body: `${session.full_name} hasn't run End of Day, and the branch closed over ${session.late_close_buffer_minutes} minutes ago.`,
            data: { registerSessionId: session.id },
          },
          sourceKey: `till_left_open:${session.id}`,
        });
      }
    });
  }

  /** Claims (org, job, period) and runs it. A failed run can be retried after RETRY_AFTER_MS. */
  private async runOnce(org: Org, job: string, periodKey: string, fn: () => Promise<void>): Promise<void> {
    const claimed = await this.systemDb
      .insertInto('job_runs')
      .values({ organization_id: org.id, job, period_key: periodKey })
      .onConflict((oc) => oc.doNothing())
      .returning('job')
      .executeTakeFirst();
    const retried = claimed
      ? undefined
      : await this.systemDb
          .updateTable('job_runs')
          .set({ started_at: sql`now()`, error: null })
          .where('organization_id', '=', org.id)
          .where('job', '=', job)
          .where('period_key', '=', periodKey)
          .where('finished_at', 'is', null)
          .where('error', 'is not', null)
          .where('started_at', '<', new Date(Date.now() - RETRY_AFTER_MS))
          .returning('job')
          .executeTakeFirst();
    if (!claimed && !retried) return;

    try {
      await fn();
      await this.mark(org.id, job, periodKey, { finished: true });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error(`${job} for ${org.name} (${periodKey}) failed: ${message}`);
      await this.mark(org.id, job, periodKey, { error: message.slice(0, 1000) });
    }
  }

  private mark(orgId: string, job: string, periodKey: string, outcome: { finished: true } | { error: string }) {
    return this.systemDb
      .updateTable('job_runs')
      .set('finished' in outcome ? { finished_at: sql`now()` } : { error: outcome.error })
      .where('organization_id', '=', orgId)
      .where('job', '=', job)
      .where('period_key', '=', periodKey)
      .execute();
  }

  // ─── Jobs ──────────────────────────────────────────────────────────────────────

  /** INS-01/INS-03: the evening summary for owners and managers. */
  private async dailyDigest(org: Org, date: string): Promise<void> {
    await this.tenantDb.forOrganization(org.id, async (trx) => {
      const summary = await this.summaries.build(trx, date, org.timezone);
      const message = formatDigest(summary, org.name, org.currency);
      await this.notifications.create(trx, {
        organizationId: org.id,
        userIds: await this.notifications.supervisors(trx),
        draft: { kind: 'daily_digest', severity: 'info', title: message.title, body: message.body, data: { date, sms: message.sms } },
        sourceKey: `daily_digest:${date}`,
      });
    });
  }

  /** Batches entering their expiry warning window: one alert per batch, ever, summarised per day. */
  private async expiringStock(org: Org, date: string): Promise<void> {
    await this.tenantDb.forOrganization(org.id, async (trx) => {
      const due = await sql<{ id: string; name: string; unit: string; batch_number: string | null; expiry_date: string; quantity: number; branch: string }>`
        select l.id, p.name, p.unit, l.batch_number, l.expiry_date::text as expiry_date, v.quantity, loc.name as branch
          from stock_lots l
          join products p on p.id = l.product_id
          join locations loc on loc.id = l.location_id
          join organizations o on o.id = l.organization_id
          join stock_lot_levels v on v.lot_id = l.id and v.condition = 'available' and v.quantity > 0
         where l.expiry_alerted_at is null
           and l.expiry_date is not null
           and l.expiry_date <= ${date}::date + coalesce(p.expiry_warning_days, o.default_expiry_warning_days)
         order by l.expiry_date`.execute(trx);
      if (due.rows.length === 0) return;
      await trx.updateTable('stock_lots').set({ expiry_alerted_at: new Date() }).where('id', 'in', due.rows.map((r) => r.id)).execute();
      const first = due.rows[0]!;
      const more = due.rows.length - 1;
      await this.notifications.create(trx, {
        organizationId: org.id,
        userIds: await this.notifications.supervisors(trx),
        draft: {
          kind: 'stock_expiring',
          severity: 'warning',
          title: due.rows.length === 1 ? `${first.name} expires on ${first.expiry_date}` : `${due.rows.length} batches expiring soon`,
          body:
            `${first.name}${first.batch_number ? ` (batch ${first.batch_number})` : ''}: ${first.quantity} ${first.unit} at ${first.branch}, expires ${first.expiry_date}` +
            (more > 0 ? `, and ${more} more. Open Inventory > Batches to discount, move or return them.` : '. Discount it, move it to a busier branch, or return it to the supplier.'),
          data: { lotIds: due.rows.map((r) => r.id) },
        },
        sourceKey: `stock_expiring:${date}`,
      });
    });
  }

  /** Credit terms: alert once when a debt passes its due date. One message per customer. */
  private async pastDue(trx: Transaction<DB>, org: Org, date: string, recipients: string[]): Promise<void> {
    const due = await trx
      .selectFrom('debt_records as d')
      .innerJoin('customers as c', 'c.id', 'd.customer_id')
      .select(['d.id', 'd.customer_id', 'c.name', 'd.amount_kobo', 'd.paid_kobo', 'd.due_date'])
      .where('d.status', '=', 'open')
      .where('d.due_date', '<', date)
      .execute();
    const newlyPastDue = new Map<string, { name: string; totalMinor: number; count: number; earliest: string }>();
    for (const d of due) {
      const inserted = await trx
        .insertInto('debt_overdue_alerts')
        .values({ organization_id: org.id, debt_record_id: d.id, bucket: 'past_due' })
        .onConflict((oc) => oc.doNothing())
        .returning('bucket')
        .executeTakeFirst();
      if (!inserted) continue;
      const entry = newlyPastDue.get(d.customer_id) ?? { name: d.name, totalMinor: 0, count: 0, earliest: d.due_date! };
      entry.totalMinor += d.amount_kobo - d.paid_kobo;
      entry.count += 1;
      if (d.due_date! < entry.earliest) entry.earliest = d.due_date!;
      newlyPastDue.set(d.customer_id, entry);
    }
    for (const [customerId, c] of newlyPastDue) {
      await this.notifications.create(trx, {
        organizationId: org.id,
        userIds: recipients,
        draft: {
          kind: 'debt_overdue',
          severity: 'warning',
          title: `${c.name}: ${formatMoney(c.totalMinor, org.currency)} is now overdue`,
          body: `${c.count} debt${c.count === 1 ? '' : 's'} passed ${c.count === 1 ? 'its' : 'their'} due date (${c.earliest}). See the aging report to follow up.`,
          data: { customerId },
        },
        sourceKey: `debt_past_due:${customerId}:${date}`,
      });
    }
  }

  /** DEBT-03: alert once when a debt crosses 30, 60 and 90 days. One message per customer. */
  private async overdueDebts(org: Org, date: string, now: Date): Promise<void> {
    await this.tenantDb.forOrganization(org.id, async (trx) => {
      const debts = await trx
        .selectFrom('debt_records as d')
        .innerJoin('customers as c', 'c.id', 'd.customer_id')
        .select(['d.id', 'd.customer_id', 'c.name', 'd.amount_kobo', 'd.paid_kobo', 'd.created_at'])
        .where('d.status', '=', 'open')
        .where('d.created_at', '<', new Date(now.getTime() - 30 * 86_400_000))
        .execute();

      const crossed = new Map<string, { name: string; totalMinor: number; worst: string; count: number }>();
      for (const d of debts) {
        const bucket = bucketFor(ageInDays(d.created_at, now));
        if (bucket === 'days0to30') continue;
        const inserted = await trx
          .insertInto('debt_overdue_alerts')
          .values({ organization_id: org.id, debt_record_id: d.id, bucket })
          .onConflict((oc) => oc.doNothing())
          .returning('bucket')
          .executeTakeFirst();
        if (!inserted) continue; // already alerted for this bucket

        const entry = crossed.get(d.customer_id) ?? { name: d.name, totalMinor: 0, worst: bucket, count: 0 };
        entry.totalMinor += d.amount_kobo - d.paid_kobo;
        entry.count += 1;
        if (bucket > entry.worst) entry.worst = bucket;
        crossed.set(d.customer_id, entry);
      }

      const recipients = await this.notifications.supervisors(trx);
      await this.pastDue(trx, org, date, recipients);
      const label: Record<string, string> = { days31to60: '30', days61to90: '60', days90plus: '90' };
      for (const [customerId, c] of crossed) {
        await this.notifications.create(trx, {
          organizationId: org.id,
          userIds: recipients,
          draft: {
            kind: 'debt_overdue',
            severity: c.worst === 'days90plus' ? 'critical' : 'warning',
            title: `${c.name}: ${formatMoney(c.totalMinor, org.currency)} now over ${label[c.worst]} days`,
            body: `${c.count} debt${c.count === 1 ? '' : 's'} passed ${label[c.worst]} days unpaid. See the aging report to follow up.`,
            data: { customerId },
          },
          sourceKey: `debt_overdue:${customerId}:${date}`,
        });
      }
    });
  }
}
