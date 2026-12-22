/**
 * The Paychecks screen's numbers. Pure (scripts/test-cashflow-view.mjs).
 * The copy can be days old, so paydays that have passed since are dropped.
 */
import type { Earner, PaychecksDoc, PayMonth } from '../docs/types';
import { shortMonth } from '../spending/months';

export type Payday = PaychecksDoc['upcoming'][number];
type Recent = PaychecksDoc['recent'][number];

export interface PayBar {
  month: string;
  /** 'Jan' */
  short: string;
  /** 'Jan 2027' */
  label: string;
  value: number;
  /** Past months count what arrived; the others what should. */
  actual: boolean;
  received: number;
  checks: number;
  /** One check more than the schedule guarantees. */
  extra: boolean;
}

export interface PaychecksView {
  empty: boolean;
  /** Everyone paid on the next payday. */
  next: { date: string; pays: { name: string; amount: number }[]; total: number } | null;
  upcoming: Payday[];
  bars: PayBar[];
  recent: (Recent & { payer: string; variance: number | null })[];
}

const BARS = 12;

export function paychecksView(doc: PaychecksDoc, today: string): PaychecksView {
  const upcoming = doc.upcoming.filter((p) => p.date >= today);
  const house = doc.household.next_payday;
  const date = upcoming[0]?.date ?? (house && house.date >= today ? house.date : null);
  const listed = upcoming.filter((p) => p.date === date);
  const pays = (listed.length > 0 ? listed : date && house ? [house] : []).map(({ name, amount }) => ({ name, amount }));
  const earner = new Map(doc.earners.map((e) => [e.key, e]));
  return {
    empty: doc.earners.length === 0 && doc.other_income.length === 0,
    next: date ? { date, pays, total: pays.reduce((s, p) => s + p.amount, 0) } : null,
    upcoming,
    bars: doc.earners.length === 0 ? [] : doc.months.slice(0, BARS).map(bar),
    recent: doc.recent.map((r) => {
      const e = earner.get(r.earner);
      return { ...r, payer: e?.payer ?? r.name, variance: e ? variance(r, e) : null };
    }),
  };
}

function bar(m: PayMonth): PayBar {
  const actual = m.period === 'past';
  return {
    month: m.month,
    short: shortMonth(m.month),
    label: m.label,
    value: actual ? m.received_total : m.expected_total,
    actual,
    received: m.received_total,
    checks: m.paycheck_count,
    extra: m.is_extra_month,
  };
}

/**
 * How far a check was from the usual one at the time: before a raise, that
 * was the old amount. Null when it is as good as the same.
 */
export function variance(r: { date: string; amount: number }, e: Pick<Earner, 'typical_net' | 'change'>): number | null {
  const before = e.change?.since != null && r.date < e.change.since;
  const usual = before ? e.change!.previous_per_check : e.typical_net;
  const diff = r.amount - usual;
  return Math.abs(diff) >= Math.max(1, usual * 0.01) ? diff : null;
}
