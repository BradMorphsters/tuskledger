/**
 * Reads behind the Spending tab. The SQL is built in spending/sql.ts and
 * spending/filters.ts, where the money rules are written down and tested;
 * this file runs it and shapes the rows. Read-only.
 */
import {
  budgetLine,
  byRisk,
  type BudgetLine,
  type CategoryAmount,
} from '../spending/breakdown';
import {
  pageQuery,
  summaryQuery,
  type FilterSummary,
  type TxnFilters,
} from '../spending/filters';
import {
  addDays,
  addMonths,
  cutoffDay,
  monthBounds,
  monthOf,
  monthWindow,
  type MonthTotals,
} from '../spending/months';
import type { Charge } from '../spending/recurring';
import {
  budgetLinesQuery,
  CATEGORY,
  CATEGORY_RANK_SQL,
  categoryTotalsQuery,
  flowCountsQuery,
  merchantChargesQuery,
  merchantTotalsQuery,
  monthIncomeQuery,
  monthlyTotalsQuery,
  pickFlow,
  topMerchantsQuery,
  type Flow,
  type Query,
} from '../spending/sql';
import type { TransactionRow } from './queries';
import { getDb } from './sqlite';

async function all<T>(q: Query): Promise<T[]> {
  return (await getDb()).getAllAsync<T>(q.sql, q.params);
}

async function first<T>(q: Query): Promise<T | null> {
  return (await getDb()).getFirstAsync<T>(q.sql, q.params);
}

/** Oldest month in the mirror; null while it is empty. */
export async function firstMonth(): Promise<string | null> {
  const r = await first<{ d: string | null }>({ sql: 'SELECT MIN(date) AS d FROM transactions', params: [] });
  return r?.d ? monthOf(r.d) : null;
}

// ── Transactions list ────────────────────────────────────────────────

export function transactionsPage(
  f: TxnFilters, today: string, limit: number, offset: number,
): Promise<TransactionRow[]> {
  return all<TransactionRow>(pageQuery(f, today, limit, offset));
}

export async function transactionsSummary(f: TxnFilters, today: string): Promise<FilterSummary> {
  const r = await first<{ [K in keyof FilterSummary]: number | null }>(summaryQuery(f, today));
  return {
    count: r?.count ?? 0,
    transfers: r?.transfers ?? 0,
    net: r?.net ?? 0,
    transferNet: r?.transferNet ?? 0,
  };
}

export interface FilterOptions {
  /** Every account with transactions, busiest first; closed ones last. */
  accounts: { id: number; label: string; closed: boolean }[];
  /** Every category in use, most used first. */
  categories: string[];
  firstMonth: string | null;
}

export async function filterOptions(): Promise<FilterOptions> {
  const [accounts, categories, first] = await Promise.all([
    all<{ id: number; label: string; closed: number }>({
      sql: `SELECT a.id, COALESCE(a.custom_name, a.name) AS label,
                   COALESCE(a.status, 'active') = 'closed' AS closed
            FROM accounts a JOIN transactions t ON t.account_id = a.id
            GROUP BY a.id ORDER BY closed, COUNT(t.id) DESC`,
      params: [],
    }),
    all<{ category: string }>({
      sql: `SELECT ${CATEGORY} AS category FROM transactions t GROUP BY 1 ORDER BY COUNT(*) DESC, category`,
      params: [],
    }),
    firstMonth(),
  ]);
  return {
    accounts: accounts.map((a) => ({ ...a, closed: !!a.closed })),
    categories: categories.map((c) => c.category),
    firstMonth: first,
  };
}

// ── Spending overview ────────────────────────────────────────────────

export interface MerchantAmount {
  merchant: string;
  amount: number;
  cnt: number;
  category: string;
}

export interface MonthBudget {
  /** The budget's own total, or the sum of its lines when it has none (or 0). */
  limit: number;
  /** All spending this month, budgeted or not, like budgetProgress(). */
  spent: number;
  lines: BudgetLine[];
}

export interface SpendingMonth {
  month: string;
  first: string;
  spending: number;
  income: number;
  /** Transactions of any kind in the month. */
  count: number;
  window: string[];
  /** Covers the window and the three months before `month`. */
  monthly: MonthTotals[];
  categories: CategoryAmount[];
  ranking: string[];
  budget: MonthBudget | null;
  merchants: MerchantAmount[];
}

const BARS = 6;

/** Everything on the Spending screen for one month; null = empty mirror. */
export async function spendingMonth(month: string, today: string): Promise<SpendingMonth | null> {
  const oldest = await firstMonth();
  if (!oldest) return null;
  const { since, until } = monthBounds(month);
  const window = monthWindow(month, monthOf(today), BARS);
  const from = [window[0], addMonths(month, -3)].sort()[0];
  const cutoff = cutoffDay(month, today);

  const [monthly, totals, categories, ranking, merchants] = await Promise.all([
    all<MonthTotals>(monthlyTotalsQuery({
      since: `${from}-01`, until: monthBounds(window[BARS - 1]).until, cutoff,
    })),
    first<{ income: number | null; cnt: number }>(monthIncomeQuery(since, until)),
    all<CategoryAmount>(categoryTotalsQuery({
      prevSince: `${addMonths(month, -1)}-01`, since, until, cutoff,
    })),
    all<{ category: string }>({ sql: CATEGORY_RANK_SQL, params: [] }),
    all<MerchantAmount>(topMerchantsQuery({ since, until, limit: 5 })),
  ]);
  const spending = monthly.find((m) => m.month === month)?.amount ?? 0;
  return {
    month,
    first: oldest,
    spending,
    income: totals?.income ?? 0,
    count: totals?.cnt ?? 0,
    window,
    monthly,
    categories,
    ranking: ranking.map((r) => r.category),
    budget: await monthBudget(month, spending),
    merchants,
  };
}

async function budgetHead(month: string) {
  return first<{ id: number; total_limit: number | null }>({
    sql: 'SELECT id, total_limit FROM budgets WHERE month = ? AND year = ?',
    params: [Number(month.slice(5, 7)), Number(month.slice(0, 4))],
  });
}

async function budgetLines(budgetId: number, month: string): Promise<BudgetLine[]> {
  const { since, until } = monthBounds(month);
  const rows = await all<{ category: string; limit_amount: number; spent: number | null }>(
    budgetLinesQuery(budgetId, since, until),
  );
  return rows.map((r) => budgetLine(r.category, r.limit_amount, r.spent)).sort(byRisk);
}

async function monthBudget(month: string, spending: number): Promise<MonthBudget | null> {
  const head = await budgetHead(month);
  if (!head) return null;
  const lines = await budgetLines(head.id, month);
  if (head.total_limit == null && lines.length === 0) return null;
  return {
    limit: head.total_limit || lines.reduce((s, l) => s + l.limit, 0),
    spent: spending,
    lines,
  };
}

// ── Category ─────────────────────────────────────────────────────────

export interface CategoryMonth {
  month: string;
  first: string;
  flow: Flow;
  amount: number;
  window: string[];
  /** Covers the window and the twelve months before `month`. */
  monthly: MonthTotals[];
  budget: BudgetLine | null;
  merchants: MerchantAmount[];
}

export async function categoryMonth(
  category: string, month: string, today: string, wanted: Flow | null,
): Promise<CategoryMonth | null> {
  const oldest = await firstMonth();
  if (!oldest) return null;
  const scope = { category };
  const counts = await first<Record<Flow, number>>(flowCountsQuery(scope));
  const flow = counts ? pickFlow(counts, wanted) : 'spending';
  const { since, until } = monthBounds(month);
  const window = monthWindow(month, monthOf(today), 12);
  const [monthly, merchants, head] = await Promise.all([
    all<MonthTotals>(monthlyTotalsQuery({
      since: `${addMonths(month, -12)}-01`,
      until: monthBounds(window[11]).until,
      cutoff: cutoffDay(month, today),
      flow,
      scope,
    })),
    all<MerchantAmount>(topMerchantsQuery({ since, until, category, flow, limit: 5 })),
    budgetHead(month),
  ]);
  const lines = head && flow === 'spending' ? await budgetLines(head.id, month) : [];
  return {
    month,
    first: oldest,
    flow,
    amount: monthly.find((m) => m.month === month)?.amount ?? 0,
    window,
    monthly,
    budget: lines.find((l) => l.category === category) ?? null,
    merchants,
  };
}

// ── Merchant ─────────────────────────────────────────────────────────

export interface MerchantOverview {
  flow: Flow;
  first: string;
  category: string | null;
  monthTotal: number;
  /** Rolling 365 days and refunds counted as visits, like merchantStats(). */
  yearTotal: number;
  yearCount: number;
  total: number;
  count: number;
  firstDate: string | null;
  window: string[];
  monthly: MonthTotals[];
  /** Newest first, refunds left out. */
  charges: Charge[];
}

export async function merchantOverview(
  merchant: string, today: string, wanted: Flow | null,
): Promise<MerchantOverview | null> {
  const oldest = await firstMonth();
  if (!oldest) return null;
  const scope = { merchant };
  const counts = await first<Record<Flow, number>>(flowCountsQuery(scope));
  if (!counts || counts.spending + counts.income + counts.transfers === 0) return null;
  const flow = pickFlow(counts, wanted);
  const month = monthOf(today);
  const window = monthWindow(month, month, 12);
  const [totals, monthly, charges, latest] = await Promise.all([
    first<{
      cnt: number; total: number | null; yearCnt: number; yearTotal: number | null;
      monthTotal: number | null; firstDate: string | null;
    }>(merchantTotalsQuery({
      merchant, flow, yearSince: addDays(today, -365), monthSince: `${month}-01`,
    })),
    all<MonthTotals>(monthlyTotalsQuery({
      since: `${window[0]}-01`, until: monthBounds(month).until, cutoff: 31, flow, scope,
    })),
    all<Charge>(merchantChargesQuery(merchant, flow, 40)),
    first<{ category: string }>({
      sql: `SELECT ${CATEGORY} AS category FROM transactions t
            WHERE COALESCE(t.merchant_name, t.name) = ? ORDER BY t.date DESC, t.id DESC LIMIT 1`,
      params: [merchant],
    }),
  ]);
  return {
    flow,
    first: oldest,
    category: latest?.category ?? null,
    monthTotal: totals?.monthTotal ?? 0,
    yearTotal: totals?.yearTotal ?? 0,
    yearCount: totals?.yearCnt ?? 0,
    total: totals?.total ?? 0,
    count: totals?.cnt ?? 0,
    firstDate: totals?.firstDate ?? null,
    window,
    monthly,
    charges,
  };
}
