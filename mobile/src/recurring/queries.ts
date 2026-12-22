/**
 * The laptop names merchants after its own clean-up, so a document's name
 * isn't always the one the mirror groups by. This finds the mirror's name.
 */
import { getDb } from '../db/sqlite';
import { MERCHANT } from '../spending/sql';

export interface Known {
  name: string;
  /** A day this merchant charged or paid, with the (positive) amount. */
  date: string;
  amount: number;
  income: boolean;
}

/** The mirror's name for it, or null when the phone has no such merchant. */
export async function mirrorMerchant(k: Known): Promise<string | null> {
  const db = await getDb();
  const exact = await db.getFirstAsync<{ merchant: string }>(
    `SELECT ${MERCHANT} AS merchant FROM transactions t
     WHERE ${MERCHANT} = ? COLLATE NOCASE
     GROUP BY 1 ORDER BY COUNT(*) DESC LIMIT 1`,
    [k.name],
  );
  if (exact) return exact.merchant;
  // Same day, same amount, same direction. Two different ones: don't guess.
  const same = await db.getAllAsync<{ merchant: string }>(
    `SELECT DISTINCT ${MERCHANT} AS merchant FROM transactions t
     WHERE t.date = ? AND ABS(t.amount - ?) < 0.005 AND t.is_transfer = 0 LIMIT 2`,
    [k.date, k.income ? -k.amount : k.amount],
  );
  return same.length === 1 ? same[0].merchant : null;
}
