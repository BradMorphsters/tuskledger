/**
 * Wealth maths: period changes, portfolio weights, gain, debt shares.
 *
 * No runtime imports, so scripts/test-wealth.mjs can load it under plain
 * Node. Totals come from db/queries.ts (netWorth, investmentsRollup);
 * nothing here works out net worth a second way.
 *
 * null always means "the data can't answer this"; callers hide the figure.
 */
import type { AccountBreakdownGroup, HoldingRow } from '../db/queries';

const DAY = 86400000;

// ── Dates ────────────────────────────────────────────────────────────

/** The laptop sends naive UTC timestamps; JS would read those as local. */
export function serverMs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const naive = /T\d/.test(iso) && !/(Z|[+-]\d{2}:?\d{2})$/i.test(iso);
  const ms = Date.parse(naive ? `${iso}Z` : iso);
  return Number.isFinite(ms) ? ms : null;
}

export const STALE_DAYS = 7;

/** Whole days since the last update, or null while it is still fresh. */
export function staleDays(updatedAt: string | null | undefined, nowMs = Date.now()): number | null {
  const ms = serverMs(updatedAt);
  if (ms == null) return null;
  const days = Math.floor((nowMs - ms) / DAY);
  return days >= STALE_DAYS ? days : null;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** 'YYYY-MM-DD' → 'Mar 4', with the year once it isn't this one. */
export function dateLabel(iso: string, now = new Date()): string {
  const [y, m, d] = iso.slice(0, 10).split('-').map(Number);
  if (!y || !m || !d || m > 12) return iso;
  return `${MONTHS[m - 1]} ${d}${y === now.getFullYear() ? '' : `, ${y}`}`;
}

/** Local calendar date, the same convention as snapshot dates. */
export function localDate(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

const dayNumber = (iso: string) => Date.parse(`${iso}T00:00:00Z`) / DAY;

// ── History ──────────────────────────────────────────────────────────

export type Metric = 'net' | 'assets' | 'liabilities';

export interface SnapshotRow {
  date: string;
  net_worth: number | null;
  total_assets: number | null;
  total_liabilities: number | null;
}

export interface HistoryPoint {
  date: string;
  net: number;
  /** null when the snapshot has no usable split. */
  assets: number | null;
  liabilities: number | null;
}

const finite = (n: number | null | undefined): n is number =>
  typeof n === 'number' && Number.isFinite(n);

/**
 * Snapshots in date order. The split columns default to 0, so they are
 * trusted only where assets minus liabilities gives the stored net worth.
 */
export function cleanHistory(rows: readonly SnapshotRow[]): HistoryPoint[] {
  const out: HistoryPoint[] = [];
  for (const r of rows) {
    if (!finite(r.net_worth) || !Number.isFinite(dayNumber(r.date))) continue;
    const a = r.total_assets;
    const l = r.total_liabilities;
    const split = finite(a) && finite(l) && Math.abs(a - l - r.net_worth) < 1;
    out.push({
      date: r.date,
      net: r.net_worth,
      assets: split ? a : null,
      liabilities: split ? l : null,
    });
  }
  return out.sort((x, y) => (x.date < y.date ? -1 : x.date > y.date ? 1 : 0));
}

/**
 * End the series on the live figure, so the line finishes on the number in
 * the headline. Replaces that day's snapshot, which may be hours older.
 */
export function withLivePoint(
  points: readonly HistoryPoint[],
  live: { net: number; assets: number; liabilities: number },
  asOf: string,
): HistoryPoint[] {
  if (points.length === 0) return [];
  const last = points[points.length - 1].date;
  const date = asOf > last ? asOf : last;
  return [...points.filter((p) => p.date < date), { date, ...live }];
}

export type RangeKey = '1M' | '3M' | '1Y' | 'All';

export const RANGES: readonly { key: RangeKey; days: number | null; slack: number; spoken: string }[] = [
  { key: '1M', days: 30, slack: 5, spoken: 'past month' },
  { key: '3M', days: 91, slack: 10, spoken: 'past 3 months' },
  { key: '1Y', days: 365, slack: 20, spoken: 'past year' },
  { key: 'All', days: null, slack: 0, spoken: 'all history' },
];

/**
 * Index of the point a range starts from. Snapshots exist only for days
 * the laptop ran, so the nearest one counts, but only within `slack` days:
 * a 12-day-old snapshot must not pass for "a month ago".
 */
function startIndex(points: readonly HistoryPoint[], key: RangeKey, metric: Metric): number {
  const range = RANGES.find((r) => r.key === key);
  const last = points.length - 1;
  if (!range || last < 1) return -1;
  if (range.days == null) {
    const i = points.findIndex((p) => p[metric] != null);
    return i < last ? i : -1;
  }
  return rangeStart(points, range.days, range.slack, (p) => p[metric] != null);
}

/** Index of the point nearest to `days` before the last one, or -1. Home's
 *  hero uses it too, so the same range gives the same change on both. */
export function rangeStart<P extends { date: string }>(
  points: readonly P[],
  days: number,
  slack: number,
  usable: (p: P) => boolean = () => true,
): number {
  const last = points.length - 1;
  if (last < 1) return -1;
  const target = dayNumber(points[last].date) - days;
  let best = -1;
  let bestGap = slack;
  for (let i = 0; i < last; i++) {
    if (!usable(points[i])) continue;
    const gap = Math.abs(dayNumber(points[i].date) - target);
    if (gap < bestGap || (gap === bestGap && best < 0)) {
      best = i;
      bestGap = gap;
    }
  }
  return best;
}

/**
 * Ranges the history can answer. "All" is left out when it would only
 * repeat the longest fixed range.
 */
export function availableRanges(points: readonly HistoryPoint[]): RangeKey[] {
  const out: RangeKey[] = [];
  let longest = -1;
  for (const r of RANGES) {
    const i = startIndex(points, r.key, 'net');
    if (i < 0) continue;
    if (r.days != null) {
      out.push(r.key);
      longest = i;
    } else if (
      longest < 0 ||
      dayNumber(points[longest].date) - dayNumber(points[i].date) > STALE_DAYS
    ) {
      out.push(r.key);
    }
  }
  return out;
}

export interface PeriodChange {
  delta: number;
  /** Fraction. null when the start is not positive or the sign flipped. */
  pct: number | null;
  fromDate: string;
}

export function periodChange(
  points: readonly HistoryPoint[],
  key: RangeKey,
  metric: Metric = 'net',
): PeriodChange | null {
  const i = startIndex(points, key, metric);
  if (i < 0) return null;
  const from = points[i][metric];
  const to = points[points.length - 1][metric];
  if (from == null || to == null) return null;
  const delta = to - from;
  return {
    delta,
    pct: from > 0 && to >= 0 ? delta / from : null,
    fromDate: points[i].date,
  };
}

/** The points a range covers, from the one its change is measured from. */
export function sliceRange(
  points: readonly HistoryPoint[],
  key: RangeKey,
  metric: Metric = 'net',
): HistoryPoint[] {
  const i = startIndex(points, key, metric);
  return i < 0 ? [] : points.slice(i);
}

/** At least two snapshots with a split, not counting the live point. */
export function hasSplit(points: readonly HistoryPoint[]): boolean {
  return points.slice(0, -1).filter((p) => p.assets != null).length >= 2;
}

// ── Percent text ─────────────────────────────────────────────────────

/** Fraction → '4.2%' / '38%'. Never "<1%": the sign would survive masking. */
export function percent(fraction: number | null | undefined): string {
  if (!finite(fraction)) return '—';
  const p = Math.abs(fraction) * 100;
  const s = p.toFixed(p < 9.95 ? 1 : 0);
  return `${fraction < 0 && Number(s) !== 0 ? '−' : ''}${s}%`;
}

export function signedPercent(fraction: number | null | undefined): string {
  const s = percent(fraction);
  return finite(fraction) && fraction > 0 && !/^0\.0%$/.test(s) ? `+${s}` : s;
}

// ── Assets against liabilities ───────────────────────────────────────

export interface Leverage {
  /** Parts of the bar, adding up to 1. */
  assetPart: number;
  debtPart: number;
  /** Debt as a fraction of assets; null with no assets. */
  debtToAssets: number | null;
}

export function leverage(assets: number, liabilities: number): Leverage | null {
  const a = Math.max(0, finite(assets) ? assets : 0);
  const l = Math.max(0, finite(liabilities) ? liabilities : 0);
  if (a + l === 0) return null;
  return {
    assetPart: a / (a + l),
    debtPart: l / (a + l),
    debtToAssets: a > 0 ? l / a : null,
  };
}

export interface Debt {
  key: string;
  /** null for manual entries, which have no transactions. */
  accountId: number | null;
  name: string;
  kind: string;
  balance: number;
  /** Fraction of everything owed. */
  share: number;
}

/** Balances owed, largest first. Paid-off and overpaid accounts are left out. */
export function debts(groups: readonly AccountBreakdownGroup[]): Debt[] {
  const owed = groups
    .filter((g) => g.side === 'liability')
    .flatMap((g) => g.items.map((a) => ({ g, a })))
    .filter(({ a }) => a.current_balance > 0.005);
  const total = owed.reduce((s, { a }) => s + a.current_balance, 0);
  return owed
    .map(({ g, a }) => ({
      key: `${g.key}:${a.id}`,
      accountId: g.key.startsWith('manual-') ? null : a.id,
      name: a.name,
      kind: g.key === 'credit' ? 'Credit card' : g.key === 'loan' ? 'Loan' : 'Manual entry',
      balance: a.current_balance,
      share: a.current_balance / total,
    }))
    .sort((x, y) => y.balance - x.balance);
}

/** Names used by more than one account, lower-cased; those rows need the mask. */
export function repeatedNames(names: readonly string[]): Set<string> {
  const seen = new Set<string>();
  const twice = new Set<string>();
  for (const n of names) {
    const k = n.trim().toLowerCase();
    if (seen.has(k)) twice.add(k);
    seen.add(k);
  }
  return twice;
}

// ── Portfolio ────────────────────────────────────────────────────────

/** Security facts HoldingRow doesn't carry, by holding id. */
export interface HoldingMeta {
  id: number;
  account_id: number;
  plaid_security_id: string;
  is_cash: boolean;
  updated_at: string | null;
  /** Date of the closing price, when that is the price in use. */
  close_price_date: string | null;
}

export interface Lot extends HoldingRow {
  updated_at: string | null;
  close_price_date: string | null;
}

/** One security, however many accounts hold it. */
export interface Position {
  /** holdings.id of the largest lot; the route param for Holding. */
  id: number;
  title: string;
  /** Security name, or '' when the title already is the name. */
  subtitle: string;
  assetClass: string;
  isCash: boolean;
  quantity: number;
  price: number | null;
  value: number;
  /** Known only when every lot reports one. */
  basis: number | null;
  gain: number | null;
  gainPct: number | null;
  /** Largest first. */
  lots: Lot[];
}

export function assetClass(type: string | null, isCash = false): string {
  const t = (type ?? '').trim().toLowerCase();
  if (isCash) return 'Cash';
  switch (t) {
    case 'equity': return 'Stocks';
    case 'etf': return 'ETFs';
    case 'mutual fund': return 'Funds';
    case 'fixed income':
    case 'bond': return 'Bonds';
    case 'cash': return 'Cash';
    case 'cryptocurrency': return 'Crypto';
    case 'derivative': return 'Options';
    case '':
    case 'other': return 'Other';
    default: return t.charAt(0).toUpperCase() + t.slice(1);
  }
}

/** Institutions send 0 for "unknown", so only a positive basis is real. */
export function knownBasis(h: { cost_basis: number | null }): number | null {
  return finite(h.cost_basis) && h.cost_basis > 0 ? h.cost_basis : null;
}

/** Merge holdings of the same security, largest position first. */
export function buildPositions(
  holdings: readonly HoldingRow[],
  meta: readonly HoldingMeta[],
): Position[] {
  const metaById = new Map(meta.map((m) => [m.id, m]));
  const groups = new Map<string, { lots: Lot[]; isCash: boolean }>();
  for (const h of holdings) {
    const m = metaById.get(h.id);
    const key = m?.plaid_security_id ?? `holding:${h.id}`;
    const isCash = !!m?.is_cash || (h.type ?? '').toLowerCase() === 'cash';
    const g = groups.get(key) ?? { lots: [], isCash };
    g.lots.push({
      ...h,
      updated_at: m?.updated_at ?? null,
      close_price_date: m?.close_price_date ?? null,
    });
    groups.set(key, g);
  }
  const out = [...groups.values()].map(({ lots, isCash }): Position => {
    lots.sort((a, b) => b.value - a.value);
    const top = lots[0];
    const value = lots.reduce((s, l) => s + l.value, 0);
    const bases = isCash ? [] : lots.map(knownBasis).filter(finite);
    const basis = bases.length === lots.length ? bases.reduce((s, b) => s + b, 0) : null;
    const hasTicker = top.ticker !== '—' && top.ticker !== '';
    const title = isCash && (!hasTicker || top.ticker.startsWith('CUR:'))
      ? 'Cash'
      : hasTicker ? top.ticker : top.security_name;
    return {
      id: top.id,
      title,
      subtitle: top.security_name === title ? '' : top.security_name,
      assetClass: assetClass(top.type, isCash),
      isCash,
      quantity: lots.reduce((s, l) => s + l.quantity, 0),
      price: top.price,
      value,
      basis,
      gain: basis == null ? null : value - basis,
      gainPct: basis == null ? null : (value - basis) / basis,
      lots,
    };
  });
  return out.sort((a, b) => b.value - a.value);
}

/** Fraction of the portfolio; null when there is no positive total. */
export function weight(value: number, total: number): number | null {
  return finite(value) && finite(total) && total > 0 ? value / total : null;
}

export interface PortfolioGain {
  gain: number;
  pct: number;
  /** Fraction of the non-cash portfolio that has a cost basis. */
  coverage: number;
}

/**
 * Unrealized gain over the holdings that report a cost basis, and only
 * those. (InvestmentsRollup.total_gain also counts the full balance of
 * accounts with no basis as gain.)
 */
export function portfolioGain(
  positions: readonly Position[],
  total: number,
): PortfolioGain | null {
  let value = 0;
  let basis = 0;
  let cash = 0;
  for (const p of positions) {
    if (p.isCash) {
      cash += p.value;
      continue;
    }
    for (const l of p.lots) {
      const b = knownBasis(l);
      if (b == null) continue;
      value += l.value;
      basis += b;
    }
  }
  if (basis <= 0) return null;
  const invested = total - cash;
  return {
    gain: value - basis,
    pct: (value - basis) / basis,
    coverage: invested > 0 ? Math.min(1, Math.max(0, value / invested)) : 1,
  };
}

/** Share held by the `n` largest non-cash positions; null with n or fewer. */
export function concentration(
  positions: readonly Position[],
  total: number,
  n = 3,
): number | null {
  const real = positions.filter((p) => !p.isCash && p.value > 0).sort((a, b) => b.value - a.value);
  if (real.length <= n) return null;
  return weight(real.slice(0, n).reduce((s, p) => s + p.value, 0), total);
}

export type SortKey = 'value' | 'gain' | 'name';

/** Unknown gains go last, whatever the size of the position. */
export function sortPositions(positions: readonly Position[], by: SortKey): Position[] {
  const out = [...positions];
  if (by === 'name') return out.sort((a, b) => a.title.localeCompare(b.title) || b.value - a.value);
  if (by === 'gain') {
    return out.sort((a, b) => {
      if (a.gainPct == null || b.gainPct == null) {
        return Number(a.gainPct == null) - Number(b.gainPct == null) || b.value - a.value;
      }
      return b.gainPct - a.gainPct || b.value - a.value;
    });
  }
  return out.sort((a, b) => b.value - a.value);
}

export interface Slice {
  key: string;
  label: string;
  value: number;
}

export const BALANCE_ONLY = 'Balance only';

const CENT = 0.005;

/**
 * Allocation by asset class. Accounts that report a balance but no
 * holdings get their own slice, so the ring adds up to the headline total.
 */
export function slicesByClass(positions: readonly Position[], total: number): Slice[] {
  const by = new Map<string, number>();
  let sum = 0;
  for (const p of positions) {
    by.set(p.assetClass, (by.get(p.assetClass) ?? 0) + p.value);
    sum += p.value;
  }
  const out = [...by].filter(([, v]) => v > CENT).sort((a, b) => b[1] - a[1]);
  if (total - sum > CENT) out.push([BALANCE_ONLY, total - sum]);
  return out.map(([label, value]) => ({ key: label, label, value }));
}

export interface InvestmentAccount {
  id: number;
  label: string;
  balance: number;
}

/**
 * Allocation by account, on the rule investmentsRollup() uses: holdings
 * where an account has any, otherwise its balance.
 */
export function slicesByAccount(
  holdings: readonly HoldingRow[],
  meta: readonly HoldingMeta[],
  accounts: readonly InvestmentAccount[],
): Slice[] {
  const itemised = new Set(meta.map((m) => m.account_id));
  const by = new Map<number, { label: string; value: number }>();
  for (const h of holdings) {
    const s = by.get(h.account_id) ?? { label: h.account_label, value: 0 };
    s.value += h.value;
    by.set(h.account_id, s);
  }
  for (const a of accounts) {
    if (!itemised.has(a.id)) by.set(a.id, { label: a.label, value: a.balance });
  }
  return [...by]
    .filter(([, s]) => s.value > CENT)
    .map(([id, s]) => ({ key: String(id), ...s }))
    .sort((a, b) => b.value - a.value);
}
