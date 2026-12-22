/**
 * SQL for the Spending tab: pure builders, no database handle, so
 * scripts/test-spending.mjs can run them against a real SQLite.
 *
 * The money rules are the ones in db/queries.ts:
 *   spending  amount > 0 OR is_refund = 1, transfers excluded; a refund
 *             is a negative spending line, so sums net it
 *   income    amount < 0 AND is_refund = 0, transfers excluded
 *
 * Values are always bound. Only the constants below are ever spliced in.
 * Every query aliases transactions as `t`.
 */

export interface Query {
  sql: string;
  params: (string | number)[];
}

export const SPEND = '((t.amount > 0 OR t.is_refund = 1) AND t.is_transfer = 0)';
export const INCOME = '(t.amount < 0 AND t.is_refund = 0 AND t.is_transfer = 0)';
export const CATEGORY = "COALESCE(t.custom_category, t.category, 'Uncategorized')";
export const MERCHANT = 'COALESCE(t.merchant_name, t.name)';

/** What a category or merchant page adds up. */
export type Flow = 'spending' | 'income' | 'transfers';

/** One category or one merchant, by the names the rows show. */
export type Scope = { category: string } | { merchant: string };

const scopeColumn = (s: Scope) => ('category' in s ? CATEGORY : MERCHANT);
const scopeValue = (s: Scope) => ('category' in s ? s.category : s.merchant);

/** The flow a transaction counts towards. */
export function flowOf(t: { amount: number; is_transfer: boolean; is_refund: boolean }): Flow {
  if (t.is_transfer) return 'transfers';
  return t.amount > 0 || t.is_refund ? 'spending' : 'income';
}

/** Row filter and signed amount (positive = more of that flow). */
const FLOW: Record<Flow, { where: string; value: string }> = {
  spending: { where: SPEND, value: 't.amount' },
  income: { where: INCOME, value: '-t.amount' },
  transfers: { where: '(t.is_transfer = 1)', value: 'ABS(t.amount)' },
};

/** Which flows a scope has ever had, for pickFlow(). */
export function flowCountsQuery(scope: Scope): Query {
  return {
    sql: `SELECT COUNT(CASE WHEN ${SPEND} THEN 1 END) AS spending,
                 COUNT(CASE WHEN ${INCOME} THEN 1 END) AS income,
                 COUNT(CASE WHEN t.is_transfer = 1 THEN 1 END) AS transfers
          FROM transactions t WHERE ${scopeColumn(scope)} = ?`,
    params: [scopeValue(scope)],
  };
}

/**
 * Most pages are about spending. An employer or a "Transfer" category has
 * none, and a page of zeros would be wrong for it. `wanted` is what the
 * row that was tapped belongs to, so the page always includes it.
 */
export function pickFlow(c: Record<Flow, number>, wanted?: Flow | null): Flow {
  if (wanted && c[wanted] > 0) return wanted;
  if (c.spending > 0 && c.spending >= c.income) return 'spending';
  if (c.income > 0) return 'income';
  return c.transfers > 0 ? 'transfers' : 'spending';
}

/**
 * Totals per month in [since, until). `to_day` stops each month at
 * `cutoff`, for same-point comparisons.
 */
export function monthlyTotalsQuery(o: {
  since: string;
  until: string;
  cutoff: number;
  flow?: Flow;
  scope?: Scope;
}): Query {
  const f = FLOW[o.flow ?? 'spending'];
  const params: (string | number)[] = [o.cutoff, o.since, o.until];
  if (o.scope) params.push(scopeValue(o.scope));
  return {
    sql: `SELECT substr(t.date, 1, 7) AS month,
                 SUM(${f.value}) AS amount,
                 SUM(CASE WHEN CAST(substr(t.date, 9, 2) AS INTEGER) <= ? THEN ${f.value} ELSE 0 END) AS toDay,
                 COUNT(*) AS cnt
          FROM transactions t
          WHERE t.date >= ? AND t.date < ? AND ${f.where}
            ${o.scope ? `AND ${scopeColumn(o.scope)} = ?` : ''}
          GROUP BY 1 ORDER BY 1`,
    params,
  };
}

export function monthIncomeQuery(since: string, until: string): Query {
  return {
    sql: `SELECT SUM(CASE WHEN ${INCOME} THEN -t.amount ELSE 0 END) AS income, COUNT(*) AS cnt
          FROM transactions t WHERE t.date >= ? AND t.date < ?`,
    params: [since, until],
  };
}

/** Spending per category, with the previous month up to the same day. */
export function categoryTotalsQuery(o: {
  prevSince: string;
  since: string;
  until: string;
  cutoff: number;
}): Query {
  return {
    sql: `SELECT ${CATEGORY} AS category,
                 SUM(CASE WHEN t.date >= ? THEN t.amount ELSE 0 END) AS amount,
                 SUM(CASE WHEN t.date < ? AND CAST(substr(t.date, 9, 2) AS INTEGER) <= ?
                          THEN t.amount ELSE 0 END) AS previous,
                 COUNT(CASE WHEN t.date >= ? THEN 1 END) AS cnt
          FROM transactions t
          WHERE t.date >= ? AND t.date < ? AND ${SPEND}
          GROUP BY 1 HAVING cnt > 0 ORDER BY amount DESC, category`,
    params: [o.since, o.since, o.cutoff, o.since, o.prevSince, o.until],
  };
}

/** Every spending category, largest first over all history (colour order). */
export const CATEGORY_RANK_SQL =
  `SELECT ${CATEGORY} AS category FROM transactions t WHERE ${SPEND}
   GROUP BY 1 HAVING SUM(t.amount) > 0 ORDER BY SUM(t.amount) DESC, category`;

export function topMerchantsQuery(o: {
  since: string;
  until: string;
  category?: string;
  flow?: Flow;
  limit: number;
}): Query {
  const f = FLOW[o.flow ?? 'spending'];
  const params: (string | number)[] = [o.since, o.until];
  if (o.category != null) params.push(o.category);
  params.push(o.limit);
  return {
    sql: `SELECT ${MERCHANT} AS merchant, SUM(${f.value}) AS amount, COUNT(*) AS cnt,
                 MAX(${CATEGORY}) AS category
          FROM transactions t
          WHERE t.date >= ? AND t.date < ? AND ${f.where}
            ${o.category != null ? `AND ${CATEGORY} = ?` : ''}
          GROUP BY 1 HAVING SUM(${f.value}) > 0 ORDER BY amount DESC, merchant LIMIT ?`,
    params,
  };
}

export function budgetLinesQuery(budgetId: number, since: string, until: string): Query {
  return {
    sql: `SELECT bc.category, bc.limit_amount,
                 (SELECT SUM(t.amount) FROM transactions t
                   WHERE ${CATEGORY} = bc.category AND t.date >= ? AND t.date < ? AND ${SPEND}) AS spent
          FROM budget_categories bc WHERE bc.budget_id = ?`,
    params: [since, until, budgetId],
  };
}

/** `yearSince` is the start of the rolling 365 days merchantStats() uses. */
export function merchantTotalsQuery(o: {
  merchant: string;
  flow: Flow;
  yearSince: string;
  monthSince: string;
}): Query {
  const f = FLOW[o.flow];
  return {
    sql: `SELECT COUNT(*) AS cnt, SUM(${f.value}) AS total,
                 COUNT(CASE WHEN t.date >= ? THEN 1 END) AS yearCnt,
                 SUM(CASE WHEN t.date >= ? THEN ${f.value} ELSE 0 END) AS yearTotal,
                 SUM(CASE WHEN t.date >= ? THEN ${f.value} ELSE 0 END) AS monthTotal,
                 MIN(t.date) AS firstDate
          FROM transactions t WHERE ${MERCHANT} = ? AND ${f.where}`,
    params: [o.yearSince, o.yearSince, o.monthSince, o.merchant],
  };
}

/** Latest charges or deposits, newest first, for detectRecurring(). Refunds left out. */
export function merchantChargesQuery(merchant: string, flow: Flow, limit: number): Query {
  const f = FLOW[flow];
  return {
    sql: `SELECT t.date, ${f.value} AS amount FROM transactions t
          WHERE ${MERCHANT} = ? AND ${f.where} AND t.is_refund = 0
          ORDER BY t.date DESC, t.id DESC LIMIT ?`,
    params: [merchant, limit],
  };
}
