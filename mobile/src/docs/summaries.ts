/**
 * One line about each document for the "More" rows. Pure: the caller passes
 * in the formatters and masks the result, so money keeps its "$".
 *
 * Each line repeats the headline of the screen it opens, so it takes the
 * figure from that screen's own view model. `today` is there because a copy
 * can be days old, and the screens leave out what has passed since.
 */
import { forecastView } from '../cashflow/forecast';
import { gainView, isPartial, withOpenWindows } from '../investing/view';
import { paychecksView } from '../paychecks/view';
import { goalCounts, totalOwed } from '../planning/math';
import { recurringView } from '../recurring/view';
import { percent } from '../wealth/math';
import type { DocData } from './types';

export interface Formatters {
  /** 1234.5 → '$1,235' */
  money(n: number): string;
  /** 'YYYY-MM-DD' → 'May 8' */
  day(iso: string): string;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export function recurringLine(d: DocData['recurring'], f: Formatters, today: string): string {
  const v = recurringView(d, today);
  if (v.empty) return 'Nothing found yet';
  if (v.activeCount === 0) return 'Nothing active';
  return `${f.money(v.monthly)} a month · ${plural(v.activeCount, 'item')}`;
}

export function cashFlowLine(d: DocData['cashflow'], f: Formatters, today: string): string {
  const { points, low, end } = forecastView(d, today, 0);
  if (points.length < 2 || !end) return 'Sync for a new forecast';
  return low
    ? `Lowest ${f.money(low.balance)} on ${f.day(low.date)}`
    : `Projected ${f.money(end.balance)} on ${f.day(end.date)}`;
}

export function paychecksLine(d: DocData['paychecks'], f: Formatters, today: string): string {
  const { next } = paychecksView(d, today);
  if (next) return `Next ${f.day(next.date)} · ${f.money(next.total)}`;
  return d.earners.length > 0 ? 'No payday expected soon' : 'No regular paycheck found';
}

export function loansLine(d: DocData['loans'], f: Formatters): string {
  const owed = totalOwed(d.loans);
  if (owed <= 0) return 'Nothing owed';
  const end = d.summary.totals.debt_free_date;
  // The date only covers loans whose terms are known.
  const year = end && d.summary.excluded.length === 0 ? ` · done in ${end.slice(0, 4)}` : '';
  return `${f.money(owed)} owed${year}`;
}

export function goalsLine(d: DocData['goals']): string {
  if (d.goals.length === 0) return 'No goals yet';
  // Not d.counts: there a finished goal can count as on track as well.
  const { onTrack, behind, done } = goalCounts(d.goals);
  const parts = [
    done > 0 && `${done} done`,
    onTrack > 0 && `${onTrack} on track`,
    behind > 0 && `${behind} behind`,
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(' · ') : plural(d.goals.length, 'goal');
}

export function retirementLine(d: DocData['retirement'], f: Formatters): string {
  const at = `${f.money(d.summary.projected_balance)} at ${d.inputs.retirement_age}`;
  // First, because a narrow phone cuts off the end of the line.
  return d.uses_default_inputs ? `Example, not your plan · ${at}` : at;
}

export function performanceLine(d: DocData['investments'], f: Formatters): string {
  const g = gainView(d.totals.measured, d.totals);
  if (!g) return f.money(d.totals.value);
  const pct = g.pct == null ? '' : ` (${percent(Math.abs(g.pct))})`;
  const part = isPartial(g.coverage) ? ', on part of it' : '';
  return `${g.gain < 0 ? 'Down' : 'Up'} ${f.money(Math.abs(g.gain))}${pct} unrealized${part}`;
}

export function taxLine(d: DocData['investments'], f: Formatters, today: string): string {
  const blocked = withOpenWindows(d, today).tax.do_not_rebuy.length;
  if (blocked > 0) return `${plural(blocked, 'ticker')} not to rebuy yet`;
  const { net_realized: net, match_count } = d.tax.realized;
  if (match_count === 0) return `No sales in ${d.tax.year}`;
  if (Math.abs(net) < 0.5) return `Even on sales in ${d.tax.year}`;
  return `${f.money(Math.abs(net))} ${net < 0 ? 'lost' : 'gained'} in ${d.tax.year}`;
}

export function researchLine(d: DocData['research']): string {
  if (!d.active) return 'Nothing set up';
  const { total, held } = d.counts;
  if (total === 0) return 'No alerts';
  return held > 0 ? `${plural(total, 'alert')} · ${held} on what you own` : plural(total, 'alert');
}
