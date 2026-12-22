/**
 * View-model maths for Loans, Loan, Goals and Retirement. Pure: no React
 * Native imports, so scripts/test-planning.mjs runs it under plain Node.
 *
 * The laptop computes every payoff, pace and projection. This file sorts
 * them, subtracts one from another and puts them into words; it never works
 * out a plan of its own. null means "the laptop doesn't know".
 */
import type {
  DatedBalance, Goal, Loan, LoansDoc, PayoffPlan, PaymentStep, RetirementDoc,
} from '../docs/types';

const finite = (n: number | null | undefined): n is number => typeof n === 'number' && Number.isFinite(n);
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

// ── Words ────────────────────────────────────────────────────────────

/** 0.0625 → '6.25%', 0.06 → '6%'. Mask before drawing. */
export function rateLabel(rate: number | null | undefined): string {
  return finite(rate) ? `${Number((rate * 100).toFixed(2))}%` : '—';
}

/** 27 → '2 years 3 months' */
export function duration(months: number): string {
  const n = Math.max(0, Math.round(months));
  const y = Math.floor(n / 12);
  const m = n % 12;
  if (y === 0) return plural(m, 'month');
  return m === 0 ? plural(y, 'year') : `${plural(y, 'year')} ${plural(m, 'month')}`;
}

interface Ymd { y: number; m: number; d: number }

function parse(iso: string): Ymd | null {
  const [y, m, d] = iso.slice(0, 10).split('-').map(Number);
  return y && m && d && m <= 12 && d <= 31 ? { y, m, d } : null;
}

const dayNumber = (a: Ymd) => Date.UTC(a.y, a.m - 1, a.d) / 86400000;

/** Whole months from `a` to `b`, b being the later: Jan 20 → Mar 10 is 1. */
function wholeMonths(a: Ymd, b: Ymd): number {
  return (b.y - a.y) * 12 + b.m - a.m - (b.d < a.d ? 1 : 0);
}

/** 'today', 'in 12 days', 'in 7 months', '2 months ago'. Both local dates. */
export function fromToday(today: string, iso: string): string {
  const a = parse(today);
  const b = parse(iso);
  if (!a || !b) return iso;
  const days = dayNumber(b) - dayNumber(a);
  if (days === 0) return 'today';
  const months = days > 0 ? wholeMonths(a, b) : wholeMonths(b, a);
  const span = months < 1 ? plural(Math.abs(days), 'day') : duration(months);
  return days > 0 ? `in ${span}` : `${span} ago`;
}

const KINDS: Record<string, string> = {
  mortgage: 'Mortgage',
  auto: 'Auto loan',
  student: 'Student loan',
  personal: 'Personal loan',
  'home equity': 'Home equity loan',
  heloc: 'HELOC',
  'line of credit': 'Line of credit',
};

export function loanKind(kind: string | null): string {
  if (!kind) return 'Loan';
  return KINDS[kind.toLowerCase()] ?? kind.charAt(0).toUpperCase() + kind.slice(1);
}

// ── Loans ────────────────────────────────────────────────────────────

export const isPaidOff = (l: Pick<Loan, 'balance'>) => l.balance <= 0.01;

/** Highest rate first, then loans without terms, then finished ones. */
export function sortLoans(loans: readonly Loan[]): Loan[] {
  const group = (l: Loan) => (isPaidOff(l) ? 2 : l.terms_missing || !finite(l.rate) ? 1 : 0);
  return [...loans].sort(
    (a, b) => group(a) - group(b)
      || (group(a) === 0 ? (b.rate ?? 0) - (a.rate ?? 0) : 0)
      || b.balance - a.balance,
  );
}

export const totalOwed = (loans: readonly Loan[]) =>
  loans.reduce((sum, l) => sum + Math.max(0, l.balance), 0);

/** 0..1, and 0 rather than NaN when nothing is owed. */
export function share(part: number, total: number): number {
  return total > 0 && finite(part) ? Math.max(0, Math.min(1, part / total)) : 0;
}

/** What a loan takes each month, escrow included, as in the summary total. */
export function monthlyPayment(l: Pick<Loan, 'payment' | 'escrow_monthly'>): number | null {
  return finite(l.payment) ? l.payment + (l.escrow_monthly ?? 0) : null;
}

/** Principal against interest in everything still to be paid. */
export function remainingSplit(
  l: Pick<Loan, 'balance' | 'interest_remaining'>,
): { principal: number; interest: number; interestShare: number } | null {
  if (isPaidOff(l) || !finite(l.interest_remaining)) return null;
  const interest = Math.max(0, l.interest_remaining);
  return { principal: l.balance, interest, interestShare: share(interest, l.balance + interest) };
}

/** An older laptop stops simulating here, and sends this for "never". */
export const NEVER_MONTHS = 600;

/** Does it end? A newer laptop sends null for the months and date if not. */
export function finishes<S extends { months: number | null; date: string | null }>(
  step: S,
): step is S & { months: number; date: string } {
  return finite(step.months) && step.months < NEVER_MONTHS && !!step.date;
}

/** What the loan figures are based on. The flag is missing on older laptops. */
export function loansBasis(doc: Pick<LoansDoc, 'plans'> & { uses_saved_overrides?: boolean }): string {
  switch (doc.uses_saved_overrides) {
    case true:
      return 'Worked out on the laptop, with the changes you set on its Loans page included.';
    case false:
      return 'Worked out on the laptop from the loan terms saved there.';
    default:
      return "Worked out on the laptop from the terms saved there. Rates, extra payments and exclusions typed into its Loans page stay in that browser, so they aren't included.";
  }
}

/** The next loan to end, and what that really frees: escrow carries on. */
export function nextPayoff(step: PaymentStep | null): { id: string; name: string; date: string; frees: number } | null {
  if (!step || !finishes(step)) return null;
  return {
    id: step.id,
    name: step.name,
    date: step.date,
    frees: Math.max(0, step.frees_per_month - step.escrow_continues),
  };
}

// ── Payoff planner ───────────────────────────────────────────────────

export type PlanKey = 'current' | 'avalanche' | 'snowball';
export const PLAN_NAMES: Record<PlanKey, string> = {
  current: 'Current', avalanche: 'Avalanche', snowball: 'Snowball',
};
export const PLANS: readonly { key: PlanKey; label: string }[] =
  (['current', 'avalanche', 'snowball'] as const).map((key) => ({ key, label: PLAN_NAMES[key] }));

/** `curve`, and a scenario for `current`, come from newer laptops only. */
export type Scenario = PayoffPlan & { curve?: DatedBalance[] | null };
export interface PlanChoices {
  plans: Record<PlanKey, Scenario>;
  extra_payments: readonly ({ extra_per_month: number } & { [K in PlanKey]?: Scenario | null })[];
}

/** The extra amounts the laptop worked out for a plan. */
export const extrasFor = (doc: PlanChoices, key: PlanKey): number[] =>
  doc.extra_payments.filter((e) => e[key]).map((e) => e.extra_per_month);

/** The precomputed plan for a choice, or the plain one if there is none. */
export function pickPlan(doc: PlanChoices, key: PlanKey, extra: number): Scenario {
  return (extra > 0 ? doc.extra_payments.find((e) => e.extra_per_month === extra)?.[key] : null) ?? doc.plans[key];
}

/**
 * The curve to draw beside Current's. `exact` is false when the laptop sent
 * none for this extra payment, so the line leaves it out.
 */
export function pickCurve(
  doc: PlanChoices, key: PlanKey, extra: number,
): { name: string; curve: DatedBalance[] | null; exact: boolean } {
  const own = extra > 0 ? pickPlan(doc, key, extra).curve : null;
  if (own && own.length > 1) return { name: `${PLAN_NAMES[key]} +$${extra}`, curve: own, exact: true };
  return {
    name: PLAN_NAMES[key],
    curve: key === 'current' ? null : doc.plans[key].curve ?? null,
    exact: extra <= 0,
  };
}

export type PlanDelta =
  /** One side never finishes, so there is nothing to subtract. */
  | { kind: 'unknown' }
  | { kind: 'finishes' }
  | { kind: 'same' }
  | { kind: 'differs'; months: number; interest: number };

export function planDelta(current: PayoffPlan, plan: PayoffPlan): PlanDelta {
  if (plan.months == null) return { kind: 'unknown' };
  if (current.months == null) return { kind: 'finishes' };
  // The laptop sends null savings when the comparison plan never finishes.
  if (plan.months_saved == null || plan.interest_saved == null) return { kind: 'unknown' };
  if (plan.months_saved === 0 && Math.abs(plan.interest_saved) < 0.5) return { kind: 'same' };
  return { kind: 'differs', months: plan.months_saved, interest: plan.interest_saved };
}

/**
 * The difference from Current as a sentence. `money` formats dollars, and
 * `base` names what it is compared with.
 */
export function deltaSentence(d: PlanDelta, money: (n: number) => string, base = 'Current'): string {
  switch (d.kind) {
    case 'unknown':
      return "At these payments the debt isn't paid off, so there is no date to compare.";
    case 'finishes':
      return 'Finishes, where the current payments never would.';
    case 'same':
      return `Same finish and same interest as ${base}.`;
    case 'differs': {
      const when = d.months === 0
        ? `Finishes the same month as ${base}`
        : `Finishes ${duration(Math.abs(d.months))} ${d.months > 0 ? 'sooner' : 'later'} than ${base}`;
      const cost = Math.abs(d.interest) < 0.5
        ? 'with the same interest'
        : `with ${money(Math.abs(d.interest))} ${d.interest > 0 ? 'less' : 'more'} interest`;
      return `${when}, ${cost}.`;
    }
  }
}

/** Where a loan finishes in a plan, counted from 1. */
export function payoffPosition(
  plan: PayoffPlan, id: string,
): { place: number; of: number; date: string | null } | null {
  const i = plan.payoff_order.findIndex((p) => p.id === id);
  if (i < 0) return null;
  const step = plan.payoff_order[i];
  return { place: i + 1, of: plan.payoff_order.length, date: finishes(step) ? step.date : null };
}

/**
 * A curve's balance on a date from another curve. The curves share their
 * yearly dates, and past its last point a finished one owes nothing. Any
 * other date has no answer: the laptop sent none, and we don't invent one.
 */
export function balanceOn(curve: readonly DatedBalance[], date: string): number | null {
  const hit = curve.find((p) => p.date === date);
  if (hit) return hit.balance;
  const last = curve[curve.length - 1];
  return last && last.balance <= 0.01 && date > last.date ? 0 : null;
}

export const curvePoints = (curve: readonly DatedBalance[]) => curve.map((p) => ({ x: p.date, y: p.balance }));

// ── Goals ────────────────────────────────────────────────────────────

/** Unreached goals in the laptop's order, finished ones apart. */
export function splitGoals(goals: readonly Goal[]): { open: Goal[]; done: Goal[] } {
  return { open: goals.filter((g) => !g.reached), done: goals.filter((g) => g.reached) };
}

/**
 * A finished goal can carry on_track too, so the document's counts overlap.
 * These three never count a goal twice; the verdicts are the laptop's.
 */
export function goalCounts(goals: readonly Goal[]): { onTrack: number; behind: number; done: number } {
  const { open, done } = splitGoals(goals);
  return {
    onTrack: open.filter((g) => g.on_track === true).length,
    behind: open.filter((g) => g.on_track === false).length,
    done: done.length,
  };
}

/** 0..1 for the bar. */
export const goalProgress = (g: Pick<Goal, 'progress_pct'>) => share(g.progress_pct, 100);

/** Never '100%' before the goal is reached. */
export function goalPercent(g: Pick<Goal, 'progress_pct' | 'reached'>): string {
  const p = Math.max(0, finite(g.progress_pct) ? g.progress_pct : 0);
  if (g.reached) return `${Math.max(100, Math.round(p))}%`;
  return p > 0 && p < 1 ? 'Under 1%' : `${Math.min(99, Math.floor(p))}%`;
}

export type GoalStatus = { label: string; tone: 'income' | 'warning' | 'neutral' };

export function goalStatus(g: Pick<Goal, 'reached' | 'on_track' | 'target_date'>): GoalStatus {
  if (g.reached) return { label: 'Reached', tone: 'income' };
  if (g.on_track === true) return { label: 'On track', tone: 'income' };
  if (g.on_track === false) return { label: 'Behind', tone: 'warning' };
  return { label: g.target_date ? "Can't judge yet" : 'No date set', tone: 'neutral' };
}

/** What it takes, or why the laptop gave no monthly figure. */
export function goalNeed(
  g: Pick<Goal, 'reached' | 'target_date' | 'required_per_month' | 'remaining'>,
  today: string,
  money: (n: number) => string,
): string | null {
  if (g.reached || !g.target_date) return null;
  if (finite(g.required_per_month)) return `${money(g.required_per_month)} a month to get there`;
  return g.target_date.slice(0, 10) < today
    ? `The date has passed with ${money(g.remaining)} to go`
    : `${money(g.remaining)} to go, due within a month`;
}

export function goalPace(g: Pick<Goal, 'pace_per_month'>, money: (n: number) => string): string | null {
  const p = g.pace_per_month;
  if (!finite(p)) return null;
  if (Math.abs(p) < 0.5) return 'No change over the last 90 days';
  return `${p > 0 ? 'Growing' : 'Shrinking'} about ${money(Math.abs(p))} a month over the last 90 days`;
}

// ── Retirement ───────────────────────────────────────────────────────

/**
 * Where the plan leaves its owner. Empty under default inputs: a verdict on
 * someone else's assumptions would read as one on the owner's.
 */
export function retirementOutlook(
  doc: Pick<RetirementDoc, 'uses_default_inputs' | 'inputs' | 'summary' | 'series'>,
  money: (n: number) => string,
): { label: string; value: string; note?: string }[] {
  if (doc.uses_default_inputs) return [];
  const { inputs: i, summary: s } = doc;
  const lines: { label: string; value: string; note?: string }[] = [];
  const add = (label: string, value: string, note?: string) => lines.push({ label, value, note });
  const last = doc.series[doc.series.length - 1];
  if (typeof s.on_track === 'boolean') {
    add('On track', s.on_track ? 'Yes' : 'No',
      s.on_track && last ? `The money lasts to ${last.age}`
        : finite(s.depleted_age) ? `The money runs out at ${s.depleted_age}` : undefined);
  }
  if (finite(s.gap)) {
    const short = s.gap < 0;
    add(short ? 'Short by' : 'Ahead by', money(Math.abs(s.gap)),
      `Projected balance at ${i.retirement_age} against what your spending needs`);
    if (short && finite(s.monthly_contribution_to_close_gap) && s.monthly_contribution_to_close_gap > 0) {
      add('Monthly saving to close that', money(s.monthly_contribution_to_close_gap));
    }
  }
  if (finite(s.fi_hit_age)) add('Reaches that balance at', `Age ${s.fi_hit_age}`);
  if (finite(s.combined_sustainable_income) && s.combined_sustainable_income - s.sustainable_income >= 0.5) {
    add('Yearly income with other sources', money(s.combined_sustainable_income), 'Such as a pension or Social Security');
  }
  if (finite(s.max_sustainable_income)) add('Most you could spend a year', money(s.max_sustainable_income));
  if (last && finite(s.end_balance) && s.end_balance > 0) add(`Left at ${last.age}`, money(s.end_balance));
  return lines;
}

/** Index of the day withdrawals begin: the last point before them. */
export function retirementIndex(series: RetirementDoc['series']): number {
  const i = series.findIndex((p) => p.phase === 'withdrawing');
  return i < 0 ? series.length - 1 : Math.max(0, i - 1);
}

/** 0..1 position of an age along the chart; null when it isn't on it. */
export function agePosition(series: RetirementDoc['series'], age: number): number | null {
  if (series.length < 2) return null;
  const from = series[0].age;
  const to = series[series.length - 1].age;
  return to > from && age >= from && age <= to ? (age - from) / (to - from) : null;
}

/** How long the money lasts in this projection, as a fact, not a verdict. */
export function moneyLasts(doc: Pick<RetirementDoc, 'summary' | 'series'>): string {
  const { depleted_age: out } = doc.summary;
  if (out != null) return `Runs out at ${out}`;
  const last = doc.series[doc.series.length - 1];
  return last ? `Past ${last.age}` : '—';
}

/** Bars scaled to the largest balance, and the row the chart is drawn from. */
export function sensitivityRows(
  doc: Pick<RetirementDoc, 'sensitivity' | 'inputs'>,
): { rate: number; balance: number; income: number; share: number; used: boolean }[] {
  const max = Math.max(0, ...doc.sensitivity.map((s) => s.projected_balance));
  return doc.sensitivity.map((s) => ({
    rate: s.return_rate,
    balance: s.projected_balance,
    income: s.sustainable_income,
    share: share(s.projected_balance, max),
    used: Math.abs(s.return_rate - doc.inputs.return_rate) < 1e-9,
  }));
}
