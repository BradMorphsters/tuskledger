/**
 * The forecast's numbers: what is left of it as of today, its lowest point,
 * and its events by week. Pure (scripts/test-cashflow-view.mjs).
 */
import { fitDomain, linearScale } from '../charts/scale';
import type { CashFlowDoc, ForecastEvent } from '../docs/types';
import { addDays, daysBetween, shortMonth } from '../spending/months';

export interface Point {
  date: string;
  balance: number;
}

export interface Week {
  start: string;
  end: string;
  label: string;
  events: ForecastEvent[];
  inflow: number;
  outflow: number;
  /** Projected at the end of the week, everyday spending included. */
  balance: number | null;
  /** The day `balance` is for: the week's last inside the forecast. */
  balanceOn: string | null;
}

export interface ForecastView {
  /** From today on; empty when the copy is older than its whole window. */
  points: Point[];
  /** The copy was built today, so its first balance is the real one. */
  fresh: boolean;
  start: number;
  end: Point | null;
  /** Null when the balance never drops below where it starts. */
  low: { date: string; balance: number; delta: number } | null;
  /** The balance goes under zero at some point. */
  negative: boolean;
  totalIn: number;
  totalOut: number;
  weeks: Week[];
}

/** Start of the week `iso` is in. `firstWeekday`: 0 = Sunday … 6 = Saturday. */
export function weekStart(iso: string, firstWeekday: number): string {
  return addDays(iso, -((weekdayOf(iso) - firstWeekday + 7) % 7));
}

/** 0 = Sunday. In UTC on both sides, so no time zone can move the day. */
export function weekdayOf(iso: string): number {
  return new Date(Date.parse(iso)).getUTCDay();
}

export function forecastView(doc: CashFlowDoc, today: string, firstWeekday: number): ForecastView {
  const f = doc.forecast;
  const series = f.series.filter((p) => p.date >= today);
  const fresh = f.series[0]?.date === today;
  const start = fresh ? f.starting_cash : series[0]?.balance ?? f.starting_cash;
  const lowest = series.reduce<Point | null>((m, p) => (m && m.balance <= p.balance ? m : p), null);
  // Its own low point, unless that is over and done with.
  const low = f.low_point && f.low_point.date >= today
    ? { ...f.low_point, delta: f.low_point.balance - start }
    : lowest && lowest.balance < start
      ? { date: lowest.date, balance: lowest.balance, delta: lowest.balance - start }
      : null;
  return {
    points: series.map(({ date, balance }) => ({ date, balance })),
    fresh,
    start,
    end: series[series.length - 1] ?? null,
    low,
    negative: (low?.balance ?? start) < 0,
    totalIn: series.reduce((s, p) => s + p.inflow, 0),
    totalOut: series.reduce((s, p) => s + p.outflow, 0),
    weeks: weeks(f.events.filter((e) => e.date >= today), series, today, firstWeekday),
  };
}

function weeks(events: ForecastEvent[], series: Point[], today: string, firstWeekday: number): Week[] {
  const byWeek = new Map<string, ForecastEvent[]>();
  for (const e of [...events].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))) {
    const w = weekStart(e.date, firstWeekday);
    byWeek.set(w, [...(byWeek.get(w) ?? []), e]);
  }
  const first = weekStart(today, firstWeekday);
  const total = (es: ForecastEvent[], d: 'in' | 'out') =>
    es.reduce((s, e) => (e.direction === d ? s + e.amount : s), 0);
  return [...byWeek].map(([start, es]) => {
    const end = addDays(start, 6);
    const last = series.filter((p) => p.date <= end).pop() ?? null;
    const ahead = daysBetween(first, start) / 7;
    return {
      start,
      end,
      label: ahead === 0 ? 'This week' : ahead === 1 ? 'Next week' : weekRange(start, end),
      events: es,
      inflow: total(es, 'in'),
      outflow: total(es, 'out'),
      balance: last?.balance ?? null,
      balanceOn: last?.date ?? null,
    };
  });
}

/** 'Jan 4 – 10', 'Jan 28 – Feb 3'. */
function weekRange(a: string, b: string): string {
  const d = (iso: string) => Number(iso.slice(8, 10));
  const same = a.slice(0, 7) === b.slice(0, 7);
  return `${shortMonth(a)} ${d(a)} – ${same ? '' : `${shortMonth(b)} `}${d(b)}`;
}

/** LineChart's own top and bottom padding. */
const CHART_PAD = 8;

/**
 * Where LineChart draws `date`, for a marker on top of it. The same scales
 * as the chart's for a full-bleed line without an axis or an end dot; the
 * test fails when the chart's change.
 */
export function markerAt(points: Point[], date: string, width: number, height: number): { x: number; y: number } | null {
  const at = points.find((p) => p.date === date);
  if (!at || points.length < 2 || width <= 0) return null;
  const ys = points.map((p) => p.balance);
  const dom = fitDomain(Math.min(...ys), Math.max(...ys));
  const last = points[points.length - 1].date;
  return {
    x: linearScale(0, daysBetween(points[0].date, last), 0, width)(daysBetween(points[0].date, date)),
    y: linearScale(dom.min, dom.max, height - CHART_PAD, CHART_PAD)(at.balance),
  };
}
