/** The days of a month that have already happened, from the mirror. */
import { getDb } from '../db/sqlite';
import { CATEGORY, INCOME, MERCHANT, SPEND } from '../spending/sql';
import type { ActualRow } from './calendar';

/** Income and spending from `since` to `through`, both included. Transfers
 *  are left out, as they are everywhere money in and out is added up. */
export async function actualRows(since: string, through: string): Promise<ActualRow[]> {
  const db = await getDb();
  return db.getAllAsync<ActualRow>(
    `SELECT t.id, t.date, ${MERCHANT} AS name, ${CATEGORY} AS category, t.amount, t.is_refund, t.pending
     FROM transactions t
     WHERE t.date >= ? AND t.date <= ? AND (${SPEND} OR ${INCOME})
     ORDER BY t.date, ABS(t.amount) DESC, t.id`,
    [since, through],
  );
}
