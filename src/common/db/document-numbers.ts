import { sql, type Transaction } from 'kysely';
import type { DB } from '../../database/database.types';

/** Next human-friendly number for a kind of document (sale 41, PO 7…), per business, gap-free per commit. */
export async function nextDocumentNumber(trx: Transaction<DB>, organizationId: string, name: string): Promise<number> {
  const row = await trx
    .insertInto('document_counters')
    .values({ organization_id: organizationId, name, last_value: 1 })
    .onConflict((oc) => oc.columns(['organization_id', 'name']).doUpdateSet({ last_value: sql`document_counters.last_value + 1` }))
    .returning('last_value')
    .executeTakeFirstOrThrow();
  return Number(row.last_value);
}
