/**
 * Calendar-month maths for the Spending tab: pure, no React Native.
 *
 * Months are 'YYYY-MM' and dates 'YYYY-MM-DD', both local-naive like the
 * mirror's `date` column, so they compare correctly as plain strings.
 */

const SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const LONG = ['January', 'February', 'March', 'April', 'May', 'June', 'July',
  'August', 'September', 'October', 'November', 'December'];

const pad = (n: number) => String(n).padStart(2, '0');

/** Months since year 0, so that months subtract and shift as integers. */
const toIndex = (month: string) => Number(month.slice(0, 4)) * 12 + Number(month.slice(5, 7)) - 1;
const fromIndex = (i: number) => `${Math.floor(i / 12)}-${pad((i % 12) + 1)}`;

/** The device's calendar date. toISOString() would give the UTC one. */
export function localToday(now: Date = new Date()): string {
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

export const monthOf = (iso: string) => iso.slice(0, 7);
export const dayOf = (iso: string) => Number(iso.slice(8, 10));

export function addMonths(month: string, n: number): string {
  return fromIndex(toIndex(month) + n);
}

/** Whole months from `a` to `b`. */
export function monthsBetween(a: string, b: string): number {
  return toIndex(b) - toIndex(a);
}

/** Done in UTC, where every day has 24 hours. */
export function addDays(iso: string, n: number): string {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

/** Whole days from `a` to `b`. */
export function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(b) - Date.parse(a)) / 86400000);
}

export function daysInMonth(month: string): number {
  return new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).getUTCDate();
}

/** [inclusive, exclusive) date bounds of a month. */
export function monthBounds(month: string): { since: string; until: string } {
  return { since: `${month}-01`, until: `${addMonths(month, 1)}-01` };
}

export const shortMonth = (month: string) => SHORT[Number(month.slice(5, 7)) - 1] ?? month;
export const longMonth = (month: string) => LONG[Number(month.slice(5, 7)) - 1] ?? month;
/** 'October 2026' */
export const fullMonth = (month: string) => `${longMonth(month)} ${month.slice(0, 4)}`;
export const MONTHS_SHORT: readonly string[] = SHORT;

export function isMonth(v: unknown): v is string {
  return typeof v === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(v);
}

/**
 * The `size` months a bar chart shows while `viewed` is selected. Windows
 * are pages counted back from the current month, so stepping through
 * months inside one page moves the highlight and leaves the bars still.
 */
export function monthWindow(viewed: string, current: string, size: number): string[] {
  const back = Math.max(0, monthsBetween(viewed, current));
  const end = addMonths(current, -Math.floor(back / size) * size);
  return Array.from({ length: size }, (_, i) => addMonths(end, i - size + 1));
}

// ── Comparisons ──────────────────────────────────────────────────────

/** One month's totals. `toDay` stops at the comparison's cut-off day. */
export interface MonthTotals {
  month: string;
  amount: number;
  toDay: number;
}

export interface Comparison {
  /** What was measured: the month so far, or the whole finished month. */
  amount: number;
  /** The month is still running, so every side stops at `day`. */
  partial: boolean;
  day: number;
  /** null when the mirror doesn't reach back to the previous month. */
  previous: { month: string; amount: number; delta: number } | null;
  /** null with fewer than two months to average. */
  average: { months: number; amount: number; delta: number } | null;
}

/**
 * Day of month at which to cut every month for a fair comparison: today's
 * while `month` is running, otherwise 31 (no cut). A shorter month simply
 * has no rows past its end, so it counts in full.
 */
export function cutoffDay(month: string, today: string): number {
  return month === monthOf(today) ? dayOf(today) : 31;
}

/**
 * `month` against the one before it and the mean of the `span` before it.
 * Months from `first` on that have no row count as zero (nothing was
 * spent); months before `first` are unknown and left out.
 */
export function compareMonth(
  rows: readonly MonthTotals[],
  month: string,
  today: string,
  first: string,
  span = 3,
): Comparison {
  const byMonth = new Map(rows.map((r) => [r.month, r]));
  const at = (m: string) => byMonth.get(m)?.toDay ?? 0;
  const amount = at(month);
  const known = Array.from({ length: span }, (_, i) => addMonths(month, -1 - i)).filter((m) => m >= first);
  const prev = known[0];
  const mean = known.length ? known.reduce((s, m) => s + at(m), 0) / known.length : 0;
  return {
    amount,
    partial: month === monthOf(today),
    day: cutoffDay(month, today),
    previous: prev ? { month: prev, amount: at(prev), delta: amount - at(prev) } : null,
    average: known.length >= 2 ? { months: known.length, amount: mean, delta: amount - mean } : null,
  };
}

/** 'Nov 1–21' while the month runs, 'November' once it's complete. */
export function comparedPeriod(month: string, c: Pick<Comparison, 'partial' | 'day'>): string {
  return c.partial
    ? `${shortMonth(month)} 1–${Math.min(c.day, daysInMonth(month))}`
    : longMonth(month);
}

/** Bar values: null (an empty slot) outside the mirror's history. */
export function monthValues(
  rows: readonly MonthTotals[],
  months: readonly string[],
  first: string,
  current: string,
): (number | null)[] {
  const byMonth = new Map(rows.map((r) => [r.month, r.amount]));
  return months.map((m) => (m < first || m > current ? null : byMonth.get(m) ?? 0));
}

/**
 * Mean of the finished months on a chart. The running month is left out:
 * it would drag the line down until its last day.
 */
export function finishedAverage(
  values: readonly (number | null)[],
  months: readonly string[],
  current: string,
): number | null {
  const vs = values.filter((v, i): v is number => v != null && months[i] < current);
  return vs.length >= 2 ? vs.reduce((a, b) => a + b, 0) / vs.length : null;
}
