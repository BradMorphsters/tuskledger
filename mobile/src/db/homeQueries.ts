/**
 * Reads for the Home screen, beyond what queries.ts already offers.
 * loadHome() gathers everything in one go so the feed appears, and later
 * updates, as a whole.
 */
import {
  billIsOwed,
  daysUntil,
  isoDay,
  THRESHOLDS,
  type AttentionAccount,
  type AttentionBill,
  type AttentionCharge,
} from '../home/attention';
import {
  budgetProgress,
  currentMonthSummary,
  listTransactions,
  netWorth,
  netWorthHistory,
  spendingPace,
  type BudgetProgress,
  type MonthSummary,
  type NetWorthPoint,
  type SpendingPace,
  type TransactionRow,
} from './queries';
import { getDb } from './sqlite';

export interface HomeBill extends AttentionBill {
  /** Counted from today; negative = overdue. */
  days_until: number;
}

export interface HomeData {
  /** When this was read; the rules and labels use it as "now". */
  now: Date;
  /** Nothing mirrored at all: first run, or just wiped. */
  empty: boolean;
  /** Null when there is no account or manual entry to add up. */
  net: number | null;
  history: NetWorthPoint[];
  month: MonthSummary;
  bills: HomeBill[];
  budget: BudgetProgress | null;
  pace: SpendingPace | null;
  recent: TransactionRow[];
  accounts: AttentionAccount[];
  charges: AttentionCharge[];
}

export async function loadHome(now = new Date()): Promise<HomeData> {
  const [has, nw, history, month, bills, budget, pace, recent, accounts, charges] = await Promise.all([
    mirrorContents(),
    netWorth(),
    netWorthHistory(400), // a year, plus the slack rangeStart() allows
    currentMonthSummary(),
    homeBills(now),
    budgetProgress(),
    spendingPace(),
    listTransactions({ limit: 5 }),
    openAccounts(),
    recentLargeCharges(now),
  ]);
  return {
    now,
    empty: !has.balances && !has.transactions,
    net: has.balances ? nw.net : null,
    history,
    month,
    bills,
    budget,
    pace,
    recent,
    accounts,
    charges,
  };
}

async function mirrorContents(): Promise<{ balances: boolean; transactions: boolean }> {
  const db = await getDb();
  const r = await db.getFirstAsync<{ b: number; t: number }>(
    `SELECT (EXISTS(SELECT 1 FROM accounts) OR EXISTS(SELECT 1 FROM manual_assets)) AS b,
            EXISTS(SELECT 1 FROM transactions) AS t`,
  );
  return { balances: !!r?.b, transactions: !!r?.t };
}

/** Every bill with something to pay, soonest first. */
async function homeBills(now: Date): Promise<HomeBill[]> {
  const db = await getDb();
  const rows = await db.getAllAsync<AttentionBill>(
    `SELECT id, account_id, account_name, kind, due_date, amount
     FROM upcoming_bills
     ORDER BY due_date ASC, id ASC`,
  );
  return rows
    .map((r) => ({ ...r, days_until: daysUntil(r.due_date, now) }))
    .filter((r) => billIsOwed(r) && Number.isFinite(r.days_until));
}

async function openAccounts(): Promise<AttentionAccount[]> {
  const db = await getDb();
  return db.getAllAsync<AttentionAccount>(
    `SELECT id, COALESCE(NULLIF(custom_name, ''), name) AS label,
            NULLIF(institution_name, '') AS institution, updated_at
     FROM accounts
     WHERE COALESCE(status, 'active') != 'closed'
     ORDER BY id`,
  );
}

const MERCHANT = 'COALESCE(merchant_name, name)';
const CATEGORY = "COALESCE(custom_category, category, 'Uncategorized')";
const CHARGE = 'amount > 0 AND is_transfer = 0 AND is_refund = 0';

/** Charges from the last few days big enough to judge, with a year of
 *  earlier charges from the same merchant and category to judge them by. */
async function recentLargeCharges(now: Date): Promise<AttentionCharge[]> {
  const u = THRESHOLDS.unusual;
  const back = (days: number) =>
    isoDay(new Date(now.getFullYear(), now.getMonth(), now.getDate() - days));
  const from = back(u.windowDays);
  const db = await getDb();
  const recent = await db.getAllAsync<{
    id: number;
    merchant: string;
    category: string;
    amount: number;
    date: string;
  }>(
    `SELECT id, ${MERCHANT} AS merchant, ${CATEGORY} AS category, amount, date
     FROM transactions
     WHERE date >= ? AND date <= ? AND amount >= ? AND ${CHARGE}
     ORDER BY amount DESC, id DESC
     LIMIT 50`,
    [from, isoDay(now), Math.min(u.merchantMinAmount, u.categoryMinAmount)],
  );
  if (recent.length === 0) return [];

  const merchants = [...new Set(recent.map((r) => r.merchant))];
  const categories = [...new Set(recent.map((r) => r.category))];
  const marks = (a: unknown[]) => a.map(() => '?').join(', ');
  const past = await db.getAllAsync<{ merchant: string; category: string; amount: number }>(
    `SELECT ${MERCHANT} AS merchant, ${CATEGORY} AS category, amount
     FROM transactions
     WHERE date >= ? AND date < ? AND ${CHARGE}
       AND (${MERCHANT} IN (${marks(merchants)}) OR ${CATEGORY} IN (${marks(categories)}))`,
    [back(u.windowDays + u.historyDays), from, ...merchants, ...categories],
  );
  return recent.map((r) => ({
    ...r,
    is_transfer: false,
    is_refund: false,
    merchantHistory: past.filter((p) => p.merchant === r.merchant).map((p) => p.amount),
    categoryHistory: past.filter((p) => p.category === r.category).map((p) => p.amount),
  }));
}

/** One transaction in the shape the list rows and detail sheet use. */
export async function transactionById(id: number): Promise<TransactionRow | null> {
  const db = await getDb();
  return db.getFirstAsync<TransactionRow>(
    `SELECT t.*,
            COALESCE(t.custom_category, t.category, 'Uncategorized') AS effective_category,
            COALESCE(t.merchant_name, t.name) AS effective_name,
            COALESCE(a.custom_name, a.name) AS account_label
     FROM transactions t
     LEFT JOIN accounts a ON a.id = t.account_id
     WHERE t.id = ?`,
    [id],
  );
}
