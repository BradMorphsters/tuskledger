/**
 * Unit tests for src/planning/math.ts. Plain Node, from mobile/:
 *   node scripts/test-planning.mjs
 * All names and amounts are made up.
 */
import assert from 'node:assert/strict';
import * as M from '../src/planning/math.ts';

let failures = 0;
function test(name, fn) {
  try {
    fn();
    console.log(`PASS  ${name}`);
  } catch (e) {
    failures++;
    console.log(`FAIL  ${name}\n      ${e.message}`);
  }
}

const money = (n) => `$${Math.round(n)}`;
const loan = (id, o = {}) => ({
  id, balance: 1000, rate: 0.05, payment: 100, escrow_monthly: null, terms_missing: false,
  interest_remaining: 50, ...o,
});
const plan = (o = {}) => ({
  months: 60, debt_free_date: '2031-06-30', total_interest: 900, interest_saved: 0, months_saved: 0,
  payoff_order: [], extra_goes_to: [], ...o,
});

test('rates and durations in words', () => {
  assert.equal(M.rateLabel(0.0625), '6.25%');
  assert.equal(M.rateLabel(0.07), '7%');
  assert.equal(M.rateLabel(0), '0%');
  assert.equal(M.rateLabel(null), '—');
  assert.equal(M.duration(0), '0 months');
  assert.equal(M.duration(1), '1 month');
  assert.equal(M.duration(12), '1 year');
  assert.equal(M.duration(27), '2 years 3 months');
});

test('distance from today', () => {
  assert.equal(M.fromToday('2026-06-15', '2026-06-15'), 'today');
  assert.equal(M.fromToday('2026-06-15', '2026-06-16'), 'in 1 day');
  assert.equal(M.fromToday('2026-06-15', '2026-07-14'), 'in 29 days');
  assert.equal(M.fromToday('2026-06-15', '2027-01-15'), 'in 7 months');
  assert.equal(M.fromToday('2026-06-15', '2027-01-14'), 'in 6 months');
  assert.equal(M.fromToday('2026-06-15', '2028-06-15'), 'in 2 years');
  assert.equal(M.fromToday('2026-06-15', '2026-04-10'), '2 months ago');
  assert.equal(M.fromToday('2026-06-15', '2026-06-14'), '1 day ago');
  assert.equal(M.fromToday('2026-06-15', 'soon'), 'soon');
});

test('loans: highest rate, then no terms, then finished', () => {
  const list = [
    loan('done', { balance: 0, rate: 0.2 }), loan('none', { terms_missing: true, rate: null }),
    loan('norate', { rate: null, balance: 5000 }), loan('low', { rate: 0.03 }),
    loan('small', { rate: 0.09, balance: 10 }), loan('big', { rate: 0.09, balance: 20 }),
  ];
  assert.deepEqual(M.sortLoans(list).map((l) => l.id), ['big', 'small', 'low', 'norate', 'none', 'done']);
  assert.equal(list[0].id, 'done', 'the input is not reordered');
  assert.equal(M.totalOwed(list), 7030);
  assert.equal(M.totalOwed([]), 0);
});

test('shares never divide by zero or leave 0..1', () => {
  assert.equal(M.share(5, 0), 0);
  assert.equal(M.share(5, 20), 0.25);
  assert.equal(M.share(30, 20), 1);
  assert.equal(M.share(-1, 20), 0);
  assert.equal(M.share(NaN, 20), 0);
});

test('payment includes escrow, and stays unknown when it is', () => {
  assert.equal(M.monthlyPayment({ payment: 100, escrow_monthly: 25 }), 125);
  assert.equal(M.monthlyPayment({ payment: 100, escrow_monthly: null }), 100);
  assert.equal(M.monthlyPayment({ payment: null, escrow_monthly: 25 }), null);
});

test('principal and interest split', () => {
  assert.deepEqual(M.remainingSplit(loan('a', { balance: 300, interest_remaining: 100 })),
    { principal: 300, interest: 100, interestShare: 0.25 });
  assert.equal(M.remainingSplit(loan('a', { interest_remaining: null })), null);
  assert.equal(M.remainingSplit(loan('a', { balance: 0 })), null);
});

test('next payoff leaves out escrow and loans that never end', () => {
  const step = { id: 'a', name: 'A', months: 8, date: '2027-02-28', frees_per_month: 500, escrow_continues: 200, total_after: 0 };
  assert.equal(M.nextPayoff(step).frees, 300);
  assert.equal(M.nextPayoff({ ...step, months: 600 }), null);
  assert.equal(M.nextPayoff({ ...step, months: null, date: null }), null, 'null means never');
  assert.equal(M.nextPayoff(null), null);
});

test('picks the precomputed scenario', () => {
  const doc = {
    plans: { current: plan(), avalanche: plan({ months: 50 }), snowball: plan({ months: 52 }) },
    extra_payments: [{ extra_per_month: 100, avalanche: plan({ months: 40 }), snowball: plan({ months: 41 }) }],
  };
  assert.equal(M.pickPlan(doc, 'avalanche', 0).months, 50);
  assert.equal(M.pickPlan(doc, 'snowball', 100).months, 41);
  assert.equal(M.pickPlan(doc, 'current', 100).months, 60, 'current takes no extra');
  assert.equal(M.pickPlan(doc, 'avalanche', 999).months, 50);
  // An older laptop: nothing for current, and no curves.
  assert.deepEqual([M.extrasFor(doc, 'current'), M.extrasFor(doc, 'snowball')], [[], [100]]);
  doc.plans.avalanche.curve = [{ date: 'a', balance: 2 }, { date: 'b', balance: 0 }];
  assert.deepEqual(M.pickCurve(doc, 'avalanche', 100), { name: 'Avalanche', curve: doc.plans.avalanche.curve, exact: false });
  assert.deepEqual(M.pickCurve(doc, 'avalanche', 0), { name: 'Avalanche', curve: doc.plans.avalanche.curve, exact: true });
  assert.deepEqual(M.pickCurve(doc, 'current', 0), { name: 'Current', curve: null, exact: true });
});

test('extra payments on the current plan, each with its own curve', () => {
  const curve = [{ date: 'a', balance: 3 }, { date: 'b', balance: 1 }];
  const doc = {
    plans: { current: plan(), avalanche: plan(), snowball: plan() },
    extra_payments: [
      { extra_per_month: 100, current: plan({ months: 45, curve }), avalanche: plan({ curve }), snowball: plan() },
      { extra_per_month: 250, current: null, avalanche: plan(), snowball: plan() },
    ],
  };
  assert.deepEqual(M.extrasFor(doc, 'current'), [100]);
  assert.equal(M.pickPlan(doc, 'current', 100).months, 45);
  assert.equal(M.pickPlan(doc, 'current', 250).months, 60);
  assert.deepEqual(M.pickCurve(doc, 'current', 100), { name: 'Current +$100', curve, exact: true });
  assert.deepEqual(M.pickCurve(doc, 'avalanche', 100), { name: 'Avalanche +$100', curve, exact: true });
  assert.equal(M.deltaSentence({ kind: 'differs', months: 15, interest: 0 }, money, 'paying nothing extra'),
    'Finishes 1 year 3 months sooner than paying nothing extra, with the same interest.');
});

test('what the loan figures are based on', () => {
  assert.match(M.loansBasis({ uses_saved_overrides: true }), /changes you set .* included/);
  assert.doesNotMatch(M.loansBasis({ uses_saved_overrides: false }), /browser|changes/);
  assert.match(M.loansBasis({}), /stay in that browser/, 'an older laptop');
});

test('difference from the current plan in words', () => {
  const say = (c, p) => M.deltaSentence(M.planDelta(c, p), money);
  assert.equal(say(plan(), plan({ months: 46, months_saved: 14, interest_saved: 250 })),
    'Finishes 1 year 2 months sooner than Current, with $250 less interest.');
  assert.equal(say(plan(), plan({ interest_saved: 20 })), 'Finishes the same month as Current, with $20 less interest.');
  assert.equal(say(plan(), plan({ months: 61, months_saved: -1, interest_saved: -5 })),
    'Finishes 1 month later than Current, with $5 more interest.');
  assert.equal(say(plan(), plan({ months: 59, months_saved: 1 })), 'Finishes 1 month sooner than Current, with the same interest.');
  assert.match(say(plan(), plan()), /^Same finish/);
  assert.match(say(plan({ months: null }), plan({ months_saved: 540, interest_saved: 9e6 })), /never would/);
  assert.match(say(plan({ months: null }), plan({ months: null })), /no date/);
});

test('place in a payoff order', () => {
  const p = plan({ payoff_order: [
    { id: 'a', name: 'A', months: 10, date: '2027-04-30' }, { id: 'b', name: 'B', months: 600, date: '2076-06-30' }] });
  assert.deepEqual(M.payoffPosition(p, 'a'), { place: 1, of: 2, date: '2027-04-30' });
  assert.equal(M.payoffPosition(p, 'b').date, null, 'the cap is not a date');
  assert.equal(M.payoffPosition(p, 'zzz'), null);
  const never = plan({ payoff_order: [{ id: 'c', name: 'C', months: null, date: null }] });
  assert.deepEqual(M.payoffPosition(never, 'c'), { place: 1, of: 1, date: null });
});

test('reading one curve at the dates of another', () => {
  const c = [{ date: '2026-06-30', balance: 100 }, { date: '2027-06-30', balance: 40 }, { date: '2027-12-30', balance: 0 }];
  assert.equal(M.balanceOn(c, '2027-06-30'), 40);
  assert.equal(M.balanceOn(c, '2028-06-30'), 0);
  assert.equal(M.balanceOn(c, '2027-09-30'), null, 'no interpolation');
  assert.equal(M.balanceOn(c.slice(0, 2), '2030-06-30'), null, 'not finished, so not zero');
  assert.equal(M.balanceOn([], '2030-06-30'), null);
});

const goal = (o = {}) => ({
  reached: false, on_track: null, target_date: null, progress_pct: 50, required_per_month: null,
  remaining: 500, pace_per_month: null, ...o,
});

test('a finished goal is counted once', () => {
  const list = [goal({ on_track: true }), goal({ on_track: false }), goal(), goal({ reached: true, on_track: true })];
  assert.deepEqual(M.goalCounts(list), { onTrack: 1, behind: 1, done: 1 });
  assert.deepEqual(M.goalCounts([]), { onTrack: 0, behind: 0, done: 0 });
});

test('progress is clamped, and 100% means reached', () => {
  assert.equal(M.goalProgress(goal({ progress_pct: 999 })), 1);
  assert.equal(M.goalPercent(goal({ progress_pct: 99.9 })), '99%');
  assert.equal(M.goalPercent(goal({ progress_pct: 0.4 })), 'Under 1%');
  assert.equal(M.goalPercent(goal({ progress_pct: 0 })), '0%');
  assert.equal(M.goalPercent(goal({ progress_pct: 150, reached: true })), '150%');
});

test('goal wording follows the laptop', () => {
  assert.equal(M.goalStatus(goal({ on_track: true })).label, 'On track');
  assert.equal(M.goalStatus(goal({ on_track: false })).label, 'Behind');
  assert.equal(M.goalStatus(goal()).label, 'No date set');
  assert.equal(M.goalStatus(goal({ target_date: '2027-01-01' })).label, "Can't judge yet");
  assert.equal(M.goalStatus(goal({ reached: true, on_track: false })).label, 'Reached');
  const need = (o) => M.goalNeed(goal(o), '2026-06-15', money);
  assert.equal(need({}), null);
  assert.equal(need({ target_date: '2027-01-01', required_per_month: 80 }), '$80 a month to get there');
  assert.equal(need({ target_date: '2026-06-30' }), '$500 to go, due within a month');
  assert.equal(need({ target_date: '2026-05-30' }), 'The date has passed with $500 to go');
  assert.equal(M.goalPace(goal(), money), null);
  assert.match(M.goalPace(goal({ pace_per_month: -20 }), money), /^Shrinking about \$20/);
  assert.match(M.goalPace(goal({ pace_per_month: 0 }), money), /^No change/);
});

const series = [
  { age: 40, year: 2026, phase: 'now' }, { age: 41, year: 2027, phase: 'accumulating' },
  { age: 42, year: 2028, phase: 'accumulating' }, { age: 43, year: 2029, phase: 'withdrawing' },
  { age: 44, year: 2030, phase: 'withdrawing' },
];

test('retirement day and its place on the chart', () => {
  assert.equal(M.retirementIndex(series), 2);
  assert.equal(M.retirementIndex(series.slice(0, 2)), 1);
  assert.equal(M.agePosition(series, 42), 0.5);
  assert.equal(M.agePosition(series, 80), null);
  assert.equal(M.agePosition(series.slice(0, 1), 40), null);
});

test('how long the money lasts', () => {
  assert.equal(M.moneyLasts({ summary: { depleted_age: 43 }, series }), 'Runs out at 43');
  assert.equal(M.moneyLasts({ summary: { depleted_age: null }, series }), 'Past 44');
  assert.equal(M.moneyLasts({ summary: { depleted_age: null }, series: [] }), '—');
});

test('a verdict only on the owner\'s own inputs', () => {
  const summary = {
    projected_balance: 800, effective_fi_number: 1000, gap: -200, on_track: false, depleted_age: 43, fi_hit_age: null,
    end_balance: 0, sustainable_income: 32, combined_sustainable_income: 32, monthly_contribution_to_close_gap: 7,
    max_sustainable_income: null, success_probability: null,
  };
  const doc = { uses_default_inputs: false, inputs: { retirement_age: 42 }, summary, series };
  const lines = (d) => M.retirementOutlook(d, money).map((l) => `${l.label}: ${l.value}`);
  assert.deepEqual(lines({ ...doc, uses_default_inputs: true }), []);
  assert.deepEqual(lines(doc), ['On track: No', 'Short by: $200', 'Monthly saving to close that: $7']);
  assert.equal(M.retirementOutlook(doc, money)[0].note, 'The money runs out at 43');
  const good = { ...summary, gap: 200, on_track: true, depleted_age: null, fi_hit_age: 41, end_balance: 90, combined_sustainable_income: 50, max_sustainable_income: 60 };
  assert.deepEqual(lines({ ...doc, summary: good }), [
    'On track: Yes', 'Ahead by: $200', 'Reaches that balance at: Age 41',
    'Yearly income with other sources: $50', 'Most you could spend a year: $60', 'Left at 44: $90']);
});

test('sensitivity bars', () => {
  const row = (return_rate, projected_balance) => ({ return_rate, projected_balance, gap: 0, sustainable_income: 1 });
  const rows = M.sensitivityRows({ inputs: { return_rate: 0.06 }, sensitivity: [row(0.04, 50), row(0.06, 100)] });
  assert.deepEqual(rows.map((r) => [r.share, r.used]), [[0.5, false], [1, true]]);
  assert.equal(M.sensitivityRows({ inputs: { return_rate: 0.06 }, sensitivity: [row(0.06, 0)] })[0].share, 0);
  assert.deepEqual(M.sensitivityRows({ inputs: { return_rate: 0.06 }, sensitivity: [] }), []);
});

console.log(failures ? `\n${failures} FAILED` : '\nALL PASS');
process.exit(failures ? 1 : 0);
