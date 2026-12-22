/**
 * View models for Performance, Tax watch, Research and the account
 * sparklines. Pure: no React Native (scripts/test-investing.mjs).
 *
 * null means the data can't answer; callers hide the figure.
 */
import type {
  AccountHistoryDoc,
  InvestmentsDoc,
  MeasuredGain,
  ResearchDoc,
  TaxWatch,
} from '../docs/types';
import { daysBetween } from '../spending/months';
import { type RangeKey, RANGES, rangeStart } from '../wealth/math';

const finite = (n: number | null | undefined): n is number =>
  typeof n === 'number' && Number.isFinite(n);

const isDate = (s: unknown): s is string => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);

// ── Measured gain ────────────────────────────────────────────────────

export interface GainView {
  gain: number;
  /** Fraction of cost; null without a positive cost. */
  pct: number | null;
  /** Fraction of what is invested, cash left out; null when unknown. */
  coverage: number | null;
}

/**
 * Gain over the holdings with a cost basis. Coverage is of everything
 * invested, including accounts that report only a balance, as on the
 * Wealth tab; `holdings_share` leaves those accounts out.
 */
export function gainView(
  m: MeasuredGain | null,
  whole: { value: number; cash: number },
): GainView | null {
  if (!m || !finite(m.gain)) return null;
  const invested = whole.value - whole.cash;
  const share = finite(invested) && invested > 0 ? m.value / invested : m.holdings_share;
  return {
    gain: m.gain,
    pct: m.cost_basis > 0 ? m.gain / m.cost_basis : null,
    coverage: finite(share) ? Math.min(1, Math.max(0, share)) : null,
  };
}

/** Below this the figure needs a note about what it leaves out. */
export const isPartial = (coverage: number | null) => coverage != null && coverage < 0.99;

// ── Portfolio value over time ────────────────────────────────────────

export type ValuePoint = InvestmentsDoc['value_history'][number];

export function cleanValues(history: readonly ValuePoint[] | null | undefined): ValuePoint[] {
  return (history ?? [])
    .filter((p) => isDate(p.date) && finite(p.value))
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
}

function startOf(points: readonly ValuePoint[], key: RangeKey): number {
  const range = RANGES.find((r) => r.key === key);
  if (!range || points.length < 2) return -1;
  return range.days == null ? 0 : rangeStart(points, range.days, range.slack);
}

/** Ranges the history reaches. "All" only when it adds more than a week. */
export function valueRanges(points: readonly ValuePoint[]): RangeKey[] {
  const out: RangeKey[] = [];
  let longest = -1;
  for (const { key, days } of RANGES) {
    const i = startOf(points, key);
    if (i < 0) continue;
    if (days == null && longest >= 0 && daysBetween(points[i].date, points[longest].date) <= 7) continue;
    out.push(key);
    longest = i;
  }
  return out;
}

export function sliceValues(points: readonly ValuePoint[], key: RangeKey): ValuePoint[] {
  const i = startOf(points, key);
  return i < 0 ? [] : points.slice(i);
}

// ── Tax watch ────────────────────────────────────────────────────────

export interface WatchItem {
  kind: 'rebuy' | 'harvest';
  ticker: string;
  /** The first day the constraint no longer applies. */
  date: string;
  daysLeft: number;
  /** Positive. */
  loss: number;
  accounts: string[];
  estimated: boolean;
}

/**
 * Both wash-sale lists as one, soonest first. Days are counted from the
 * phone's today: the document may be days old, and a window that has
 * closed since then is dropped.
 */
export function watchItems(tax: TaxWatch, today: string): WatchItem[] {
  const all = [
    ...(tax.do_not_rebuy ?? []).map((w) => ({
      kind: 'rebuy' as const, ticker: w.ticker, date: w.until,
      loss: w.loss, accounts: w.accounts ?? [], estimated: w.estimated,
    })),
    ...(tax.cannot_harvest_yet ?? []).map((w) => ({
      kind: 'harvest' as const, ticker: w.ticker, date: w.ok_on,
      loss: w.unrealized_loss, accounts: w.accounts ?? [], estimated: w.estimated,
    })),
  ];
  return all
    .filter((w) => isDate(w.date))
    .map((w) => ({ ...w, daysLeft: daysBetween(today, w.date) }))
    .filter((w) => w.daysLeft > 0)
    .sort((a, b) => a.daysLeft - b.daysLeft || a.ticker.localeCompare(b.ticker) || (a.kind < b.kind ? 1 : -1));
}

const tickerKey = (t: string | null | undefined) => (t ?? '').trim().toUpperCase();

export function watchFor(
  tax: TaxWatch | null | undefined,
  ticker: string | null | undefined,
  today: string,
): WatchItem[] {
  const key = tickerKey(ticker);
  if (!tax || key === '' || key === '—') return [];
  return watchItems(tax, today).filter((w) => tickerKey(w.ticker) === key);
}

/** `day` formats a date. */
export function watchHeadline(w: WatchItem, day: (iso: string) => string): string {
  return w.kind === 'rebuy' ? `Don't rebuy until ${day(w.date)}` : "Can't harvest this loss yet";
}

export function watchReason(w: WatchItem, day: (iso: string) => string): string {
  if (w.kind === 'rebuy') {
    return w.estimated
      ? "Looks sold at a loss, but the broker hasn't reported the sale. The date is a cautious estimate."
      : 'Sold at a loss. Buying it back sooner would make that a wash sale.';
  }
  return w.estimated
    ? `Looks bought recently, but the broker hasn't reported the purchase. Selling at a loss before ${day(w.date)} (an estimate) would be a wash sale.`
    : `Bought recently. Selling at a loss before ${day(w.date)} would be a wash sale.`;
}

export const daysText = (n: number) => (n === 1 ? '1 day left' : `${n} days left`);

/** 0.0425 → '4.25%', 0.22 → '22%'. */
export function rateText(rate: number | null | undefined): string {
  return finite(rate) ? `${Number((rate * 100).toFixed(2))}%` : '—';
}

type Rates = Pick<TaxWatch, 'uses_default_rates' | 'rates'>;

/** Under the estimate: whose rates it uses. */
export const taxEstimateNote = (t: Rates) =>
  (t.uses_default_rates ? 'At default rates, not yours' : 'At your rates, a rough estimate');

export function taxRatesText({ uses_default_rates: defaults, rates }: Rates): string {
  const list = `${rateText(rates.ordinary)} ordinary income, ${rateText(rates.long_term)} long-term gains, ${rateText(rates.state)} state`;
  return defaults
    ? `Default rates used: ${list}. The laptop hasn't sent rates of your own. The gains and losses above don't depend on them.`
    : `Your rates from the laptop: ${list}.`;
}

/** Which sales the totals count. Older laptops count every account. */
export function taxScopeNote(t: { year: number; excludes_tax_advantaged?: boolean; excluded_account_count?: number }): string | null {
  if (!t.excludes_tax_advantaged) {
    return "Counts sales in every linked account. Sales inside retirement accounts usually aren't taxed, so if you have any, the tax estimate is off.";
  }
  const n = t.excluded_account_count ?? 0;
  return n > 0 ? `Leaves out ${n === 1 ? '1 retirement or health account' : `${n} retirement and health accounts`}, where sales aren't taxed.` : null;
}

/** The document with closed windows removed, for its one-line summary. */
export function withOpenWindows(d: InvestmentsDoc, today: string): InvestmentsDoc {
  const open = (d.tax.do_not_rebuy ?? []).filter((w) => w.until > today);
  return { ...d, tax: { ...d.tax, do_not_rebuy: open } };
}

// ── Research ─────────────────────────────────────────────────────────

export type Alert = ResearchDoc['alerts'][number];
export type Severity = Alert['severity'];

export const SEVERITIES: readonly { key: Severity; label: string }[] = [
  { key: 'high', label: 'High' },
  { key: 'med', label: 'Medium' },
  { key: 'low', label: 'Low' },
];

/** Grouped by severity, keeping the laptop's order inside each group. */
export function alertGroups(alerts: readonly Alert[] | null | undefined) {
  return SEVERITIES.map((s) => ({
    ...s,
    alerts: (alerts ?? []).filter((a) => a.severity === s.key),
  })).filter((g) => g.alerts.length > 0);
}

const ALERT_TITLES: Record<string, string> = {
  large_below_cost: 'Large position below cost',
  overdue_catalyst: 'Expected event past due',
  invalidation_watch: 'Thesis triggers to review',
  stale: 'Research past its review date',
  flow_contract: 'Federal contract activity rising',
  flow_congress: 'Net congressional buying',
  flow_congress_sell: 'Net congressional selling',
  flow_lobbying: 'Lobbying spend rising',
  flow_darkpool: 'Off-exchange activity rising',
  dilution_watch: 'Capital-raise filings',
  insider_cluster: 'Insider filings clustering',
  earnings_soon: 'Earnings date near',
  revision_up: 'Analyst estimates moving up',
  revision_down: 'Analyst estimates moving down',
  concentration: 'Concentrated in one theme',
};

export function alertTitle(type: string | null | undefined): string {
  if (!type) return 'Note';
  const known = ALERT_TITLES[type];
  if (known) return known;
  const words = type.replace(/_/g, ' ').trim();
  return words ? words[0].toUpperCase() + words.slice(1) : 'Note';
}

/** Longer than about two lines at this text size, so it folds. */
export function isLong(message: string, fontScale: number): boolean {
  return message.length * Math.max(1, fontScale) > 90;
}

export interface TickerHolding {
  id: number;
  ticker: string;
}

/** Ticker → holdings.id. The first row wins, so pass the largest first. */
export function holdingsByTicker(rows: readonly TickerHolding[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const r of rows) {
    const key = tickerKey(r.ticker);
    if (key && !out.has(key)) out.set(key, r.id);
  }
  return out;
}

export const holdingFor = (map: Map<string, number> | null, ticker: string | null) =>
  map?.get(tickerKey(ticker)) ?? null;

// ── Account sparklines ───────────────────────────────────────────────

export const SPARK_POINTS = 30;
export const SPARK_MIN = 5;

/**
 * Account id → its last 30 balances, for accounts with 5 or more known.
 * Leading nulls go, so a new account's line fills its width; later gaps
 * stay as holes.
 */
export function accountSparks(doc: AccountHistoryDoc | null): Map<number, (number | null)[]> {
  const out = new Map<number, (number | null)[]>();
  for (const a of doc?.accounts ?? []) {
    const last = (a.balances ?? []).slice(-SPARK_POINTS).map((v) => (finite(v) ? v : null));
    if (last.filter((v) => v != null).length < SPARK_MIN) continue;
    out.set(a.account_id, last.slice(last.findIndex((v) => v != null)));
  }
  return out;
}
