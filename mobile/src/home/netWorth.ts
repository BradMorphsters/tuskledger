/**
 * The hero's numbers, as pure functions (tested in
 * scripts/test-attention.mjs along with the rest of src/home).
 */
import type { NetWorthPoint } from '../db/queries';
import { RANGES, rangeStart } from '../wealth/math';

/**
 * Snapshot history ending in the live figure, so the chart's last dot and
 * the numeral above it are always the same number. Same rule as Wealth's
 * withLivePoint(): `asOf` never goes back past the last snapshot.
 */
export function withLive(history: NetWorthPoint[], net: number, asOf: string): NetWorthPoint[] {
  const known = history.filter((p) => Number.isFinite(p.net_worth));
  if (!Number.isFinite(net)) return known;
  const date = known.reduce((d, p) => (p.date > d ? p.date : d), asOf);
  return [...known.filter((p) => p.date < date), { date, net_worth: net }];
}

/**
 * The last `days` days of a series. It starts where Wealth's range of the
 * same length does; when history is too short for that, at whatever there is.
 */
export function lastDays(series: NetWorthPoint[], days: number): NetWorthPoint[] {
  if (series.length === 0) return series;
  const start = rangeStart(series, days, RANGES.find((r) => r.days === days)?.slack ?? 0);
  if (start >= 0) return series.slice(start);
  const [y, m, d] = series[series.length - 1].date.split('-').map(Number);
  const from = new Date(Date.UTC(y, m - 1, d - days)).toISOString().slice(0, 10);
  return series.filter((p) => p.date >= from);
}

export interface RangeChange {
  amount: number;
  /** Set when history starts late, so the range's name would overclaim. */
  since: string | null;
}

/** Change across a series from lastDays(), or null if there is none to tell. */
export function rangeChange(series: NetWorthPoint[], days: number): RangeChange | null {
  if (series.length < 2) return null;
  const first = series[0];
  const last = series[series.length - 1];
  const span = (Date.parse(last.date) - Date.parse(first.date)) / 86_400_000;
  return { amount: last.net_worth - first.net_worth, since: span >= days * 0.9 ? null : first.date };
}
