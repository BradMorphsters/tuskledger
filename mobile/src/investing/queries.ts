/** Mirror reads for the investing screens. */
import { getDb } from '../db/sqlite';
import { holdingsByTicker, type TickerHolding } from './view';

/** Ticker → holdings.id of its largest lot, for links to Holding. */
export async function heldTickers(): Promise<Map<string, number>> {
  const db = await getDb();
  const rows = await db.getAllAsync<TickerHolding>(
    `SELECT h.id, s.ticker_symbol AS ticker
     FROM holdings h
     JOIN securities s USING (plaid_security_id)
     WHERE s.ticker_symbol IS NOT NULL AND s.is_cash_equivalent = 0
     ORDER BY COALESCE(h.institution_value,
                       h.quantity * COALESCE(h.institution_price, s.close_price), 0) DESC`,
  );
  return holdingsByTicker(rows);
}
