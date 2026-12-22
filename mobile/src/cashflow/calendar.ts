/**
 * The month grid: which days it has, what happened on them and what is
 * expected. Pure (scripts/test-cashflow-view.mjs).
 *
 * Days up to today hold the mirror's transactions. Today and later days
 * hold the laptop's expected bills and paychecks.
 */
import type { CashFlowDoc } from '../docs/types';
import { addDays, dayOf, daysInMonth, longMonth, monthOf } from '../spending/months';
import { weekdayOf } from './forecast';

/** A mirrored transaction that isn't a transfer. Plaid signs: positive = out. */
export interface ActualRow {
  id: number;
  date: string;
  name: string;
  category: string;
  amount: number;
  is_refund: number;
  pending: number;
}

export interface ExpectedEvent {
  date: string;
  label: string;
  amount: number;
  direction: 'in' | 'out';
}

export interface Day {
  date: string;
  when: 'past' | 'today' | 'future';
  actual: ActualRow[];
  expected: ExpectedEvent[];
  actualIn: number;
  /** Net of refunds, so it can be negative. */
  actualOut: number;
  expectedIn: number;
  expectedOut: number;
}

export interface MonthView {
  month: string;
  /** Rows of seven; null pads the first and last. */
  weeks: (Day | null)[][];
  days: Day[];
  actualIn: number;
  actualOut: number;
  expectedIn: number;
  expectedOut: number;
}

export const isIncome = (r: ActualRow) => r.amount < 0 && !r.is_refund;

/**
 * Every expected event from today on. The forecast has each occurrence for
 * 60 days, the calendar only the next one of each bill but up to the end of
 * next month: it fills in the last day or two.
 */
export function expectedEvents(doc: CashFlowDoc, today: string): ExpectedEvent[] {
  const { series, events } = doc.forecast;
  const until = series[series.length - 1]?.date ?? '';
  return [
    ...events.map(({ date, label, amount, direction }) => ({ date, label, amount, direction })),
    ...doc.calendar.days
      .filter((d) => d.date > until)
      .flatMap((d) => d.events.map(({ label, amount, direction }) => ({ date: d.date, label, amount, direction }))),
  ].filter((e) => e.date >= today);
}

/** Leave out what is expected today when it has already come in or gone out. */
function stillExpected(expected: ExpectedEvent[], actual: ActualRow[]): ExpectedEvent[] {
  const left = [...actual];
  return expected.filter((e) => {
    const i = left.findIndex(
      (r) => isIncome(r) === (e.direction === 'in') && Math.abs(Math.abs(r.amount) - e.amount) <= e.amount * 0.05,
    );
    if (i >= 0) left.splice(i, 1);
    return i < 0;
  });
}

export function monthView(
  month: string,
  today: string,
  firstWeekday: number,
  actual: readonly ActualRow[],
  expected: readonly ExpectedEvent[],
): MonthView {
  const days = Array.from({ length: daysInMonth(month) }, (_, i): Day => {
    const date = addDays(`${month}-01`, i);
    const rows = date > today ? [] : actual.filter((r) => r.date === date);
    const events = date < today ? [] : expected.filter((e) => e.date === date);
    const exp = date === today ? stillExpected(events, rows) : events;
    const sum = (d: 'in' | 'out') => exp.reduce((s, e) => (e.direction === d ? s + e.amount : s), 0);
    return {
      date,
      when: date < today ? 'past' : date === today ? 'today' : 'future',
      actual: rows,
      expected: exp,
      actualIn: rows.reduce((s, r) => (isIncome(r) ? s - r.amount : s), 0),
      actualOut: rows.reduce((s, r) => (isIncome(r) ? s : s + r.amount), 0),
      expectedIn: sum('in'),
      expectedOut: sum('out'),
    };
  });
  const lead = (weekdayOf(`${month}-01`) - firstWeekday + 7) % 7;
  const cells: (Day | null)[] = [...Array<null>(lead).fill(null), ...days];
  while (cells.length % 7) cells.push(null);
  const total = (k: 'actualIn' | 'actualOut' | 'expectedIn' | 'expectedOut') => days.reduce((s, d) => s + d[k], 0);
  return {
    month,
    weeks: Array.from({ length: cells.length / 7 }, (_, i) => cells.slice(i * 7, i * 7 + 7)),
    days,
    actualIn: total('actualIn'),
    actualOut: total('actualOut'),
    expectedIn: total('expectedIn'),
    expectedOut: total('expectedOut'),
  };
}

/** The day to show first: today, or the first with something on it. */
export function defaultDay(v: MonthView, today: string): string {
  if (monthOf(today) === v.month) return today;
  return (v.days.find((d) => d.actual.length + d.expected.length > 0) ?? v.days[0]).date;
}

// ── Words ────────────────────────────────────────────────────────────

export const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

export function ordinal(n: number): string {
  const tens = n % 100;
  const end = tens >= 11 && tens <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] ?? 'th';
  return `${n}${end}`;
}

/** 'Tuesday, December 22' */
export const dayTitle = (iso: string) => `${WEEKDAYS[weekdayOf(iso)]}, ${longMonth(iso)} ${dayOf(iso)}`;

/** 'Tuesday the 22nd, today, spent $40, expected out $120' */
export function daySpoken(d: Day, money: (n: number) => string): string {
  const parts = [`${WEEKDAYS[weekdayOf(d.date)]} the ${ordinal(dayOf(d.date))}`];
  if (d.when === 'today') parts.push('today');
  if (d.actualIn > 0) parts.push(`received ${money(d.actualIn)}`);
  if (d.actualOut > 0) parts.push(`spent ${money(d.actualOut)}`);
  if (d.actualOut < 0) parts.push(`refunded ${money(-d.actualOut)}`);
  if (d.expectedIn > 0) parts.push(`expected in ${money(d.expectedIn)}`);
  if (d.expectedOut > 0) parts.push(`expected out ${money(d.expectedOut)}`);
  if (parts.length === (d.when === 'today' ? 2 : 1)) parts.push('nothing');
  return parts.join(', ');
}

// ── First day of the week ────────────────────────────────────────────

// CLDR's weekData. Everywhere else the week starts on Monday.
const SUNDAY = new Set(('AG AS BD BR BS BT BW BZ CA CO DM DO ET GT GU HK HN ID IL IN JM JP KE KH KR LA MH MM MO MT ' +
  'MX MZ NI NP PA PE PH PK PR PT PY SA SG SV TH TT TW UM US VE VI WS YE ZA ZW').split(' '));
const SATURDAY = new Set('AF BH DJ DZ EG IQ IR JO KW LY OM QA SD SY'.split(' '));
const TAGS: Record<string, number> = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };

/**
 * 0 = Sunday … 6 = Saturday. `chosen` is iOS's AppleFirstWeekday
 * ({ gregorian: 2 } = Monday), there only when the owner picked a day in
 * Settings; `locale` is like 'en_US' or 'en-GB'.
 */
export function firstWeekday(chosen: unknown, locale: string | null | undefined): number {
  const day = Number((chosen as { gregorian?: unknown } | null | undefined)?.gregorian);
  if (Number.isInteger(day) && day >= 1 && day <= 7) return day - 1;
  const tag = /[@;-](?:fw|u-fw)[=-](sun|mon|tue|wed|thu|fri|sat)/i.exec(locale ?? '');
  if (tag) return TAGS[tag[1].toLowerCase()];
  const region = /[_-]([A-Z]{2})(?![A-Za-z])/.exec(locale ?? '')?.[1];
  if (!region) return 0;
  return SUNDAY.has(region) ? 0 : SATURDAY.has(region) ? 6 : 1;
}
