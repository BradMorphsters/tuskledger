/**
 * The "Needs attention" rules: what on Home deserves a look today.
 *
 * Pure: plain data and `now` in, ranked items out. No React Native or
 * database imports, so scripts/test-attention.mjs runs it in plain Node.
 *
 * Relation to alerts/rules.ts (the notifications): the overlapping rules
 * use the same boundaries and the same titles, and the test checks one
 * against the other. The strip looks further ahead on bills (3 days, not
 * 1) and is stricter about unusual charges. Neither mentions a bill with
 * nothing owed, or one the laptop has seen settled.
 *
 * Titles are kept short enough for one line and never contain money.
 * Details may, so render those through a mask.
 */
import type { AlertInputBill, AlertInputBudgetRow } from '../alerts/rules';
import type { SpendingPace } from '../db/pace';
import { billIsSettled } from '../docs/logic';
import { budgetState } from '../spending/breakdown';

export const THRESHOLDS = {
  /** A bill shows from this many days before it is due. */
  billSoonDays: 3,
  /** A bill this close, or past due, is urgent. */
  billUrgentDays: 1,
  /** Budget share spent may lead the share of the month gone by this much. */
  totalBudgetMargin: 0.1,
  /** Before this day, one mortgage payment would trip both pace rules. */
  paceMinDay: 7,
  /** Spending vs the usual by this day: both must hold. */
  paceOverPct: 15,
  paceOverAmount: 200,
  /** Same as the "stale" badge in the Accounts card. */
  staleDays: 7,
  /** More rows than this about stale accounts become a single one. */
  staleMaxRows: 2,
  unusual: {
    windowDays: 3,
    historyDays: 365,
    /** Against the merchant's own past charges. */
    merchantMinCount: 4,
    merchantMultiple: 3,
    merchantMinAmount: 100,
    /** Against the category, when the merchant is too new to judge. */
    categoryMinCount: 20,
    categoryMultiple: 5,
    categoryMinAmount: 250,
  },
} as const;

export type AttentionKind =
  | 'order-waiting'
  | 'bill-overdue'
  | 'bill-due'
  | 'category-over'
  | 'budget-pace'
  | 'spending-pace'
  | 'stale-account'
  | 'unusual-charge';

export type AttentionSeverity = 'urgent' | 'warn' | 'info';

export type AttentionTarget =
  | { to: 'account'; accountId: number }
  | { to: 'category'; category: string }
  | { to: 'transaction'; id: number }
  | { to: 'spending' }
  | { to: 'wealth' }
  | { to: 'trading' };

export interface AttentionItem {
  /** Stable for the same underlying event; usable as a React key. */
  id: string;
  kind: AttentionKind;
  severity: AttentionSeverity;
  title: string;
  detail: string;
  target: AttentionTarget;
}

export type AttentionBill = Pick<
  AlertInputBill,
  'id' | 'account_name' | 'kind' | 'due_date' | 'amount' | 'payment'
> & { account_id: number };

export interface AttentionBudget {
  month: number;
  year: number;
  total_limit: number | null;
  total_spent: number;
  rows: AlertInputBudgetRow[];
}

export interface AttentionAccount {
  id: number;
  label: string;
  institution: string | null;
  updated_at: string | null;
}

export interface AttentionCharge {
  id: number;
  merchant: string;
  category: string;
  /** Positive = money out. */
  amount: number;
  date: string;
  is_transfer: boolean;
  is_refund: boolean;
  /** Earlier charges in the past year, none from the current window. */
  merchantHistory: number[];
  categoryHistory: number[];
}

export interface AttentionInput {
  bills: AttentionBill[];
  budget: AttentionBudget | null;
  pace: Pick<SpendingPace, 'delta' | 'pct' | 'today' | 'month' | 'baselineWindow'> | null;
  /** Open accounts only. */
  accounts: AttentionAccount[];
  /** When the phone itself last synced. */
  lastSyncedAt: string | null;
  charges: AttentionCharge[];
  /** The trading bot's orders that can still be approved. */
  orders?: { id: string; terms: string }[];
}

const DAY_MS = 86_400_000;

/** Local calendar date as YYYY-MM-DD. */
export function isoDay(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** Whole calendar days from `now` to a YYYY-MM-DD date; NaN if malformed. */
export function daysUntil(iso: string, now: Date): number {
  const [y, m, d] = iso.split('-').map(Number);
  // UTC on both sides, so a daylight-saving change can't lose a day.
  return Math.round(
    (Date.UTC(y, m - 1, d) - Date.UTC(now.getFullYear(), now.getMonth(), now.getDate())) / DAY_MS,
  );
}

/** Is there anything to pay? An unknown amount counts as yes. */
export function billIsOwed(b: { amount: number | null }): boolean {
  return b.amount == null || b.amount > 0;
}

/** How far through the month `now` is, today included: 0..1. */
export function monthElapsed(now: Date): number {
  return now.getDate() / new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
}

/** Is the share of budget used well ahead of the share of the month gone? */
export function budgetAhead(used: number, now: Date): boolean {
  // The epsilon keeps an exact 10-point lead out, whatever the rounding.
  return (
    now.getDate() >= THRESHOLDS.paceMinDay &&
    used - monthElapsed(now) > THRESHOLDS.totalBudgetMargin + 1e-9
  );
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MONTHS_LONG = ['January', 'February', 'March', 'April', 'May', 'June', 'July',
  'August', 'September', 'October', 'November', 'December'];

/** 'September', for headings. */
export function monthName(now: Date): string {
  return MONTHS_LONG[now.getMonth()];
}

function shortDate(iso: string): string {
  const [, m, d] = iso.split('-').map(Number);
  return `${MONTHS[m - 1]} ${d}`;
}

const money = (n: number) => '$' + Math.round(Math.abs(n)).toLocaleString();
const share = (x: number) => `${Math.round(x * 100)}%`;
const days = (n: number) => `${n} day${n === 1 ? '' : 's'}`;
const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Upper median, as the laptop's large-charge rule computes it. */
function median(values: number[]): number {
  return [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
}

// ── One function per rule, each returning its rows already in order ──

function orderItems(orders: NonNullable<AttentionInput['orders']>): AttentionItem[] {
  if (orders.length === 0) return [];
  return [
    {
      id: `orders:${orders.map((o) => o.id).join(',')}`,
      kind: 'order-waiting',
      severity: 'urgent',
      title: orders.length === 1 ? 'An order needs your approval' : `${orders.length} orders need your approval`,
      detail: orders.map((o) => o.terms).join(' · '),
      target: { to: 'trading' },
    },
  ];
}

function billItems(bills: AttentionBill[], now: Date): AttentionItem[] {
  const seen = new Set<string>();
  return bills
    .map((b) => ({ b, left: daysUntil(b.due_date, now) }))
    .filter(({ b, left }) => left <= THRESHOLDS.billSoonDays && billIsOwed(b) && !billIsSettled(b.payment ?? null))
    .sort((x, y) => x.left - y.left || byText(x.b.id, y.b.id))
    .filter(({ b }) => !seen.has(b.id) && !!seen.add(b.id))
    .map(({ b, left }) => {
      const noun = b.kind === 'mortgage' ? 'Mortgage' : b.kind === 'credit_card' ? 'Card payment' : 'Bill';
      const overdue = left < 0;
      // The bank reports a due date, not whether it was met, so a paid bill
      // can look overdue until its next statement. Don't call it unpaid.
      const partly = b.payment?.status === 'partial';
      const when = overdue
        ? partly ? 'overdue' : 'due date passed'
        : left === 0
          ? 'due today'
          : left === 1
            ? 'due tomorrow'
            : `due in ${days(left)}`;
      const about = [
        b.account_name,
        b.amount != null && money(b.amount),
        overdue && `was due ${shortDate(b.due_date)}`,
        partly ? 'partly paid' : overdue && 'check it was paid',
      ];
      return {
        id: `bill:${b.id}`,
        kind: overdue ? 'bill-overdue' : 'bill-due',
        severity: left <= THRESHOLDS.billUrgentDays ? 'urgent' : 'warn',
        title: `${noun} ${when}`,
        detail: about.filter(Boolean).join(' · '),
        target: { to: 'account', accountId: b.account_id },
      };
    });
}

function categoryItems(budget: AttentionBudget): AttentionItem[] {
  const seen = new Set<string>();
  return budget.rows
    .filter((r) => r.limit_amount > 0 && ['limit', 'over'].includes(budgetState(r.spent, r.limit_amount)))
    .sort((a, b) => b.spent / b.limit_amount - a.spent / a.limit_amount || byText(a.category, b.category))
    .filter((r) => !seen.has(r.category) && !!seen.add(r.category))
    .map((r) => {
      const over = Math.round(r.spent - r.limit_amount);
      return {
        id: `category:${r.category}`,
        kind: 'category-over',
        severity: 'warn',
        title: budgetState(r.spent, r.limit_amount) === 'over' ? `${r.category} is over budget` : `${r.category} budget spent`,
        detail: `${money(r.spent)} of ${money(r.limit_amount)}${over > 0 ? ` · ${money(over)} over` : ''}`,
        target: { to: 'category', category: r.category },
      };
    });
}

function budgetPaceItems(budget: AttentionBudget, now: Date): AttentionItem[] {
  const limit = budget.total_limit ?? 0;
  if (!(limit > 0) || !Number.isFinite(budget.total_spent)) return [];
  const used = budget.total_spent / limit;
  const row = (title: string, detail: string): AttentionItem[] => [
    { id: 'budget-pace', kind: 'budget-pace', severity: 'warn', title, detail, target: { to: 'spending' } },
  ];
  const state = budgetState(budget.total_spent, limit);
  if (state === 'limit' || state === 'over') {
    const over = Math.round(budget.total_spent - limit);
    return row(
      state === 'over' ? 'Over budget for the month' : 'Monthly budget spent',
      `${money(budget.total_spent)} of ${money(limit)}${over > 0 ? ` · ${money(over)} over` : ''}`,
    );
  }
  if (!budgetAhead(used, now)) return [];
  return row('Budget is running ahead', `${share(used)} spent, ${share(monthElapsed(now))} of the month gone`);
}

/** Is spending well above the usual by this day? Shared with the alerts. */
export function spendingAhead(pace: Pick<SpendingPace, 'delta' | 'pct' | 'today'>): boolean {
  return (
    pace.today >= THRESHOLDS.paceMinDay &&
    pace.pct != null &&
    pace.pct >= THRESHOLDS.paceOverPct &&
    pace.delta >= THRESHOLDS.paceOverAmount
  );
}

function spendingPaceItems(pace: NonNullable<AttentionInput['pace']>, now: Date): AttentionItem[] {
  const fresh = pace.month === now.getMonth() + 1 && pace.today === now.getDate();
  if (!fresh || pace.pct == null || !spendingAhead(pace)) return [];
  return [
    {
      id: 'spending-pace',
      kind: 'spending-pace',
      severity: 'warn',
      title: 'Spending above usual pace',
      detail: `${money(pace.delta)} (${Math.round(pace.pct)}%) over your ${pace.baselineWindow}-month average`,
      target: { to: 'spending' },
    },
  ];
}

function staleItems(accounts: AttentionAccount[], lastSyncedAt: string | null, now: Date): AttentionItem[] {
  // Measured up to the phone's own last sync. If the phone has been away
  // for a week every account looks old, and the banner already says so.
  const synced = lastSyncedAt ? new Date(lastSyncedAt).getTime() : NaN;
  const asOf = Number.isFinite(synced) ? Math.min(synced, now.getTime()) : now.getTime();
  // The laptop sends UTC without a zone (see serverMs in wealth/math.ts).
  const utc = (iso: string) => (/T\d/.test(iso) && !/(Z|[+-]\d{2}:?\d{2})$/i.test(iso) ? `${iso}Z` : iso);
  const age = (a: AttentionAccount) =>
    a.updated_at ? Math.floor((asOf - Date.parse(utc(a.updated_at))) / DAY_MS) : NaN;

  // A broken login takes down a whole institution: one row for it.
  const groups = new Map<string, { all: number; stale: { a: AttentionAccount; age: number }[] }>();
  for (const a of accounts) {
    const key = a.institution ? `bank:${a.institution}` : `account:${a.id}`;
    const g = groups.get(key) ?? { all: 0, stale: [] };
    groups.set(key, g);
    g.all += 1;
    const n = age(a);
    if (n >= THRESHOLDS.staleDays) g.stale.push({ a, age: n });
  }
  const rows = [...groups]
    .filter(([, g]) => g.stale.length > 0)
    .map(([key, g]) => ({ key, ...g, age: Math.max(...g.stale.map((s) => s.age)) }))
    .sort((x, y) => y.age - x.age || byText(x.key, y.key));

  if (rows.length > THRESHOLDS.staleMaxRows) {
    const count = rows.reduce((n, r) => n + r.stale.length, 0);
    return [
      {
        id: 'stale:many',
        kind: 'stale-account',
        severity: 'warn',
        title: `${count} accounts aren't updating`,
        detail: `Up to ${days(rows[0].age)} old · check them on your laptop`,
        target: { to: 'wealth' },
      },
    ];
  }
  return rows.map((r) => {
    const { a } = r.stale[0];
    const one = r.stale.length === 1;
    const whole = r.stale.length === r.all && a.institution;
    return {
      id: `stale:${r.key}`,
      kind: 'stale-account',
      severity: 'warn',
      title: `${whole || !one ? a.institution : a.label} isn't updating`,
      detail: `${one ? '' : `${r.stale.length} accounts, `}${days(r.age)} old · check it on your laptop`,
      target: one ? { to: 'account', accountId: a.id } : { to: 'wealth' },
    };
  });
}

/** What the charge is measured against, or null if it isn't unusual. */
function unusualDetail(c: AttentionCharge): string | null {
  const u = THRESHOLDS.unusual;
  const beats = (history: number[], multiple: number, min: number) =>
    c.amount >= min && c.amount >= median(history) * multiple && c.amount > Math.max(...history);
  if (c.merchantHistory.length >= u.merchantMinCount) {
    return beats(c.merchantHistory, u.merchantMultiple, u.merchantMinAmount)
      ? `usually about ${money(median(c.merchantHistory))}`
      : null;
  }
  if (c.category === 'Uncategorized' || c.categoryHistory.length < u.categoryMinCount) return null;
  return beats(c.categoryHistory, u.categoryMultiple, u.categoryMinAmount)
    ? `your largest in ${c.category} in a year`
    : null;
}

function unusualItems(charges: AttentionCharge[], now: Date): AttentionItem[] {
  const seen = new Set<string>();
  return charges
    .filter((c) => {
      const ago = -daysUntil(c.date, now);
      return !c.is_transfer && !c.is_refund && c.amount > 0 && ago >= 0 && ago <= THRESHOLDS.unusual.windowDays;
    })
    .map((c) => ({ c, why: unusualDetail(c) }))
    .filter((x) => x.why != null)
    .sort((x, y) => y.c.amount - x.c.amount || y.c.id - x.c.id)
    // A charge can be here twice for a day, pending and posted.
    .filter(({ c }) => {
      const key = `${c.merchant}|${c.amount}`;
      return !seen.has(key) && !!seen.add(key);
    })
    .map(({ c, why }) => ({
      id: `charge:${c.id}`,
      kind: 'unusual-charge',
      severity: 'info',
      title: `Large charge at ${c.merchant}`,
      detail: `${money(c.amount)} on ${shortDate(c.date)} · ${why}`,
      target: { to: 'transaction', id: c.id },
    }));
}

/** Everything worth a look, most important first. Empty = all clear. */
export function buildAttention(input: AttentionInput, now: Date): AttentionItem[] {
  // Left over from last month until the next query: say nothing.
  const budget =
    input.budget && input.budget.month === now.getMonth() + 1 && input.budget.year === now.getFullYear()
      ? input.budget
      : null;
  const budgetPace = budget ? budgetPaceItems(budget, now) : [];
  return [
    ...orderItems(input.orders ?? []), // they run out within two hours
    ...billItems(input.bills, now), // overdue first, then by due date
    ...(budget ? categoryItems(budget) : []),
    ...budgetPace,
    // "You're spending fast" once is enough.
    ...(input.pace && budgetPace.length === 0 ? spendingPaceItems(input.pace, now) : []),
    ...staleItems(input.accounts, input.lastSyncedAt, now),
    ...unusualItems(input.charges, now),
  ];
}
