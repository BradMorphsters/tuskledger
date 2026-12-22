/**
 * Transactions filters: state, SQL and labels. Pure, no React Native, so
 * scripts/test-spending.mjs covers all of it.
 *
 * buildWhere() binds every value the user can type or pick; the SQL text
 * is made of constants and '?' only.
 */
import { addDays, addMonths, fullMonth, monthBounds, monthOf } from './months';
import { CATEGORY, INCOME, MERCHANT, SPEND, type Query } from './sql';

export type DateRange =
  | { kind: 'all' | 'thisMonth' | 'lastMonth' | '90d' | 'thisYear' }
  | { kind: 'month'; month: string };

export type TxnType = 'all' | 'spending' | 'income' | 'transfers' | 'refunds' | 'pending';

export interface TxnFilters {
  search: string;
  /** Exact match on the resolved merchant name. */
  merchant: string | null;
  date: DateRange;
  type: TxnType;
  accountIds: number[];
  categories: string[];
  /** Bounds on the size of the amount, whichever way the money went. */
  min: number | null;
  max: number | null;
}

export const NO_FILTERS: TxnFilters = {
  search: '',
  merchant: null,
  date: { kind: 'all' },
  type: 'all',
  accountIds: [],
  categories: [],
  min: null,
  max: null,
};

export const DATE_PRESETS: { kind: Exclude<DateRange['kind'], 'month'>; label: string }[] = [
  { kind: 'all', label: 'All time' },
  { kind: 'thisMonth', label: 'This month' },
  { kind: 'lastMonth', label: 'Last month' },
  { kind: '90d', label: '90 days' },
  { kind: 'thisYear', label: 'This year' },
];

export const TYPES: { type: TxnType; label: string }[] = [
  { type: 'all', label: 'All' },
  { type: 'spending', label: 'Spending' },
  { type: 'income', label: 'Income' },
  { type: 'transfers', label: 'Transfers' },
  { type: 'refunds', label: 'Refunds' },
  { type: 'pending', label: 'Pending' },
];

const TYPE_SQL: Record<TxnType, string | null> = {
  all: null,
  spending: SPEND,
  income: INCOME,
  transfers: 't.is_transfer = 1',
  refunds: '(t.is_refund = 1 AND t.is_transfer = 0)',
  pending: 't.pending = 1',
};

/** Inclusive `since`, exclusive `until`. */
export function dateBounds(range: DateRange, today: string): { since?: string; until?: string } {
  const month = monthOf(today);
  switch (range.kind) {
    case 'all': return {};
    case 'thisMonth': return monthBounds(month);
    case 'lastMonth': return monthBounds(addMonths(month, -1));
    case '90d': return { since: addDays(today, -89) };
    case 'thisYear': {
      const y = Number(today.slice(0, 4));
      return { since: `${y}-01-01`, until: `${y + 1}-01-01` };
    }
    case 'month': return monthBounds(range.month);
  }
}

/** Make %, _ and \ in typed text match themselves (with ESCAPE '\'). */
const likePattern = (text: string) => `%${text.replace(/[\\%_]/g, '\\$&')}%`;

const marks = (n: number) => Array(n).fill('?').join(', ');

export function buildWhere(f: TxnFilters, today: string): { where: string; params: (string | number)[] } {
  const and: string[] = [];
  const params: (string | number)[] = [];
  const add = (sql: string, ...values: (string | number)[]) => {
    and.push(sql);
    params.push(...values);
  };

  const search = f.search.trim();
  if (search) {
    // LIKE already ignores ASCII case. LOWER() would only fold ASCII, and
    // then miss accented letters that JS had lower-cased in the pattern.
    const p = likePattern(search);
    add("(t.name LIKE ? ESCAPE '\\' OR COALESCE(t.merchant_name, '') LIKE ? ESCAPE '\\')", p, p);
  }
  if (f.merchant != null) add(`${MERCHANT} = ?`, f.merchant);

  const { since, until } = dateBounds(f.date, today);
  if (since) add('t.date >= ?', since);
  if (until) add('t.date < ?', until);

  const type = TYPE_SQL[f.type];
  if (type) add(type);
  if (f.accountIds.length) add(`t.account_id IN (${marks(f.accountIds.length)})`, ...f.accountIds);
  if (f.categories.length) add(`${CATEGORY} IN (${marks(f.categories.length)})`, ...f.categories);

  const [min, max] = f.min != null && f.max != null && f.min > f.max ? [f.max, f.min] : [f.min, f.max];
  if (min != null) add('ABS(t.amount) >= ?', min);
  if (max != null) add('ABS(t.amount) <= ?', max);

  return { where: and.length ? and.join(' AND ') : '1=1', params };
}

/** One page, in the row shape of db/queries.ts. */
export function pageQuery(f: TxnFilters, today: string, limit: number, offset: number): Query {
  const { where, params } = buildWhere(f, today);
  return {
    sql: `SELECT t.id, t.account_id, t.name, t.merchant_name, t.amount, t.date,
                 t.pending, t.category, t.custom_category, t.is_transfer, t.is_refund, t.notes,
                 ${CATEGORY} AS effective_category, ${MERCHANT} AS effective_name,
                 COALESCE(a.custom_name, a.name) AS account_label
          FROM transactions t LEFT JOIN accounts a ON a.id = t.account_id
          WHERE ${where} ORDER BY t.date DESC, t.id DESC LIMIT ? OFFSET ?`,
    params: [...params, limit, offset],
  };
}

/** Count and net of everything that matches, not just the loaded pages. */
export function summaryQuery(f: TxnFilters, today: string): Query {
  const { where, params } = buildWhere(f, today);
  return {
    sql: `SELECT COUNT(*) AS count,
                 COUNT(CASE WHEN t.is_transfer = 1 THEN 1 END) AS transfers,
                 SUM(CASE WHEN t.is_transfer = 0 THEN -t.amount ELSE 0 END) AS net,
                 SUM(CASE WHEN t.is_transfer = 1 THEN -t.amount ELSE 0 END) AS transferNet
          FROM transactions t WHERE ${where}`,
    params,
  };
}

export interface FilterSummary {
  count: number;
  transfers: number;
  net: number;
  transferNet: number;
}

/**
 * Transfers stay out of the net, as in the day headings, unless they are
 * all there is; then their own net is the only useful figure.
 */
export function summaryNet(s: FilterSummary): { net: number; excluded: number } {
  return s.count > 0 && s.transfers === s.count
    ? { net: s.transferNet, excluded: 0 }
    : { net: s.net, excluded: s.transfers };
}

// ── Labels ───────────────────────────────────────────────────────────

export function dateLabel(range: DateRange): string {
  return range.kind === 'month'
    ? fullMonth(range.month)
    : DATE_PRESETS.find((p) => p.kind === range.kind)!.label;
}

const money = (n: number) => `$${Number.isInteger(n) ? n : n.toFixed(2)}`;

export function amountLabel(min: number | null, max: number | null): string {
  if (min != null && max != null) return `${money(Math.min(min, max))}–${money(Math.max(min, max))}`;
  if (min != null) return `${money(min)} or more`;
  return max != null ? `${money(max)} or less` : 'Any amount';
}

export interface FilterChip {
  key: string;
  label: string;
  /** The label holds dollar figures. */
  money?: boolean;
  /** The filters once this chip is removed. */
  without: TxnFilters;
}

/** One removable chip per active filter; search has its own field. */
export function filterChips(f: TxnFilters, accountLabel: (id: number) => string): FilterChip[] {
  const chips: FilterChip[] = [];
  if (f.merchant != null) chips.push({ key: 'merchant', label: f.merchant, without: { ...f, merchant: null } });
  if (f.date.kind !== 'all') {
    chips.push({ key: 'date', label: dateLabel(f.date), without: { ...f, date: { kind: 'all' } } });
  }
  if (f.type !== 'all') {
    chips.push({ key: 'type', label: TYPES.find((t) => t.type === f.type)!.label, without: { ...f, type: 'all' } });
  }
  for (const id of f.accountIds) {
    chips.push({
      key: `account:${id}`,
      label: accountLabel(id),
      without: { ...f, accountIds: f.accountIds.filter((x) => x !== id) },
    });
  }
  for (const c of f.categories) {
    chips.push({ key: `category:${c}`, label: c, without: { ...f, categories: f.categories.filter((x) => x !== c) } });
  }
  if (f.min != null || f.max != null) {
    chips.push({ key: 'amount', label: amountLabel(f.min, f.max), money: true, without: { ...f, min: null, max: null } });
  }
  return chips;
}

/** Kinds of filter in use, for the badge: three accounts count once. */
export function activeFilterCount(f: TxnFilters): number {
  return [
    f.merchant != null,
    f.date.kind !== 'all',
    f.type !== 'all',
    f.accountIds.length > 0,
    f.categories.length > 0,
    f.min != null || f.max != null,
  ].filter(Boolean).length;
}

/** Add or remove one item of a multi-select. */
export function toggled<T>(list: readonly T[], item: T): T[] {
  return list.includes(item) ? list.filter((x) => x !== item) : [...list, item];
}

/**
 * Typed amount → number, or null if there isn't one. The decimal pad types
 * a comma in many regions: "12,50" is 12.5 while "1,250" is 1250.
 */
export function parseAmount(text: string): number | null {
  let s = text.replace(/[^\d.,]/g, '');
  const decimal = /[.,](\d{0,2})$/.exec(s);
  s = decimal
    ? `${s.slice(0, decimal.index).replace(/[.,]/g, '')}.${decimal[1]}`
    : s.replace(/[.,]/g, '');
  const n = /\d/.test(s) ? Number(s) : NaN;
  return Number.isFinite(n) ? n : null;
}

// ── Day groups ───────────────────────────────────────────────────────

export interface Groupable {
  date: string;
  amount: number;
  is_transfer: boolean;
}

export interface DaySection<T> {
  date: string;
  /** null when it can't be stated: only transfers, or not fully loaded. */
  net: number | null;
  data: T[];
}

/**
 * Rows arrive newest first, so one pass groups them. Until the list has
 * reached its end, the last day may continue on the next page.
 */
export function groupByDay<T extends Groupable>(rows: readonly T[], complete: boolean): DaySection<T>[] {
  const out: DaySection<T>[] = [];
  for (const r of rows) {
    let day = out[out.length - 1];
    if (!day || day.date !== r.date) out.push((day = { date: r.date, net: null, data: [] }));
    day.data.push(r);
    if (!r.is_transfer) day.net = (day.net ?? 0) - r.amount;
  }
  if (!complete && out.length) out[out.length - 1].net = null;
  return out;
}
