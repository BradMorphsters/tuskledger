/**
 * What the app says without the laptop: Ask's answers from cached documents
 * (src/ask/fromDocs.ts) and whether cached estimates still hold
 * (src/insights/fresh.ts). Plain Node, from mobile/:
 *   node scripts/test-ask-docs.mjs
 * All names and amounts are made up.
 */
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

registerHooks({
  resolve: (spec, ctx, next) =>
    next(/^\.\.?\//.test(spec) && !/\.\w+$/.test(spec) ? `${spec}.ts` : spec, ctx),
});
const A = await import('../src/ask/fromDocs.ts');
const F = await import('../src/insights/fresh.ts');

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
const f = { money: (n) => `$${Math.round(n).toLocaleString('en-US')}`, day: (d) => d };

const loan = (o) => ({ id: 'x', name: 'Car', kind: 'auto', balance: 9000, rate: 0.05, payment: 300,
  payoff_date: '2029-08-01', never_pays_off: false, terms_missing: false, ...o });
const loans = (list, totals = {}, excluded = []) => ({ loans: list,
  summary: { totals: { debt_free_date: '2050-03-01', never_pays_off: false, ...totals }, excluded } });
const HOUSE = loan({ name: 'House', kind: 'mortgage', balance: 200000, rate: 0.03, payoff_date: '2050-03-01' });

test('one loan: what is left and when it ends', () => {
  assert.equal(A.loansAnswer(loans([loan(), HOUSE]), 'auto', f).answer,
    'Car: $9,000 left, paid off in August 2029 at the current payment.');
});
test('all loans: the total and the last date', () => {
  const a = A.loansAnswer(loans([loan(), HOUSE]), null, f);
  assert.equal(a.answer, '$209,000 left on 2 loans. The last one is paid off in March 2050.');
  assert.deepEqual(a.rows.map((r) => r.sub), ['August 2029', 'March 2050']);
});
test('a loan with no date never gets one', () => {
  assert.match(A.loansAnswer(loans([loan({ never_pays_off: true, payoff_date: null })]), null, f).answer, /never pays off/);
  assert.match(A.loansAnswer(loans([loan({ terms_missing: true, payoff_date: null })]), null, f).answer, /no payoff date/);
  assert.equal(A.loansAnswer(loans([loan({ balance: 0 })]), 'auto', f).answer, 'Car is paid off.');
  assert.match(A.loansAnswer(loans([loan()]), 'student', f).answer, /don't see that loan/);
  assert.match(A.loansAnswer(loans([loan(), HOUSE], {}, [{ id: 'x' }]), null, f).answer, /not counting loans without terms/);
});

const goal = (o) => ({ id: 1, name: 'Trip', goal_type: 'custom', current_amount: 500, target_amount: 2000,
  remaining: 1500, progress_pct: 25, reached: false, target_date: '2027-06-01', required_per_month: 250, on_track: false, ...o });
test('goals', () => {
  const fund = goal({ id: 2, name: 'Rainy day', goal_type: 'emergency', on_track: true, reached: true, progress_pct: 100 });
  const a = A.goalsAnswer({ goals: [goal(), fund] }, false, '2026-12-01', f);
  assert.equal(a.answer, '1 of 2 goals reached. Behind on Trip.');
  assert.equal(a.rows[0].value, '$500 of $2,000');
  assert.match(A.goalsAnswer({ goals: [goal(), fund] }, true, '2026-12-01', f).answer, /^Rainy day: .* Reached\.$/);
  assert.equal(A.goalsAnswer({ goals: [goal()] }, false, '2026-12-01', f).answer,
    'Trip: $500 of $2,000 (25%). Behind. $250 a month to get there.');
  assert.match(A.goalsAnswer({ goals: [] }, false, '2026-12-01', f).answer, /No goals/);
});

test('retirement: no verdict on example numbers', () => {
  const doc = (o, s) => ({ uses_default_inputs: false, inputs: { retirement_age: 65 }, series: [{ age: 105 }],
    summary: { projected_balance: 1e6, on_track: true, depleted_age: null, ...s }, ...o });
  assert.equal(A.retirementAnswer(doc(), f).answer,
    "Your plan is on track: $1,000,000 at 65, in today's dollars. The money lasts past 105.");
  assert.match(A.retirementAnswer(doc({}, { on_track: false, depleted_age: 82 }), f).answer, /not on track.*runs out at 82/);
  const example = A.retirementAnswer(doc({ uses_default_inputs: true }), f).answer;
  assert.match(example, /not your plan/);
  assert.doesNotMatch(example, /on track/);
});

test('investments: the measured gain, and what it leaves out', () => {
  const doc = (measured) => ({ totals: { value: 11000, cash: 1000, gain: 9999, measured },
    accounts: [{ name: 'Broker', institution: null, value: 11000 }] });
  assert.equal(A.investmentsAnswer(doc({ value: 10000, cost_basis: 8000, gain: 2000 }), f).answer,
    'Your investments are worth $11,000, $1,000 of it cash. Up $2,000 (25.0%) on what you paid.');
  assert.match(A.investmentsAnswer(doc({ value: 5000, cost_basis: 6000, gain: -1000 }), f).answer,
    /Down \$1,000 \(16\.7%\) on what you paid, for the part with a known cost\./);
  assert.doesNotMatch(A.investmentsAnswer(doc(null), f).answer, /Up|Down/);
});

test('an estimate ends with its payday, a digest with its week', () => {
  assert.equal(F.estimateEnded({ next_paycheck_date: '2027-01-02' }, '2027-01-02'), false);
  assert.equal(F.estimateEnded({ next_paycheck_date: '2027-01-02' }, '2027-01-03'), true);
  assert.equal(F.digestIsCurrent({ week_end: '2026-12-31' }, '2027-01-01'), true);
  assert.equal(F.digestIsCurrent({ week_end: '2026-12-31' }, '2027-01-02'), false);
});

if (failures) process.exit(1);
console.log('ALL PASS');
