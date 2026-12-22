/**
 * Unit tests for src/docs/logic.ts and summaries.ts. Plain Node, from mobile/:
 *   node scripts/test-docs.mjs
 * All names and amounts are made up.
 */
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

// The app's imports have no file extension; Metro adds it, Node doesn't.
registerHooks({
  resolve: (spec, ctx, next) =>
    next(/^\.\.?\//.test(spec) && !/\.\w+$/.test(spec) ? `${spec}.ts` : spec, ctx),
});
const L = await import('../src/docs/logic.ts');
const S = await import('../src/docs/summaries.ts');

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

const AT = '2026-06-30T12:00:00.123456';
const LATER = '2026-06-30T13:00:00.000000';
const ok = (data, version = 1) => ({ ok: true, version, ms: 3, data });
const res = (docs, extra = {}) => ({ docs_version: 1, generated_at: AT, as_of: '2026-06-30', docs, ...extra });
const MIN = 60_000;

test('fetches at most every 15 minutes by itself', () => {
  const now = Date.UTC(2026, 5, 30);
  assert.equal(L.shouldFetch(null, now, false), true);
  assert.equal(L.shouldFetch(now - 5 * MIN, now, false), false);
  assert.equal(L.shouldFetch(now - 15 * MIN, now, false), true);
  assert.equal(L.shouldFetch(now - 1, now, true), true);
});

test('a clock moved back, or a damaged time, never blocks fetching', () => {
  const now = Date.UTC(2026, 5, 30);
  assert.equal(L.shouldFetch(now + 60 * MIN, now, false), true);
  assert.equal(L.shouldFetch(NaN, now, false), true);
});

test('a first response fills in what it has', () => {
  const m = L.mergeDocs({}, res({ goals: ok({ goals: [] }), loans: ok({ loans: [] }) }));
  assert.deepEqual(m.changed.sort(), ['goals', 'loans']);
  assert.equal(m.support, 'supported');
  assert.deepEqual(m.docs.goals, { version: 1, fetchedAt: AT, data: { goals: [] } });
  assert.equal(m.docs.research, undefined);
});

test('a failed document keeps its earlier copy and time', () => {
  const before = L.mergeDocs({}, res({ goals: ok({ n: 1 }), loans: ok({ n: 1 }) })).docs;
  const m = L.mergeDocs(before, res(
    { goals: { ok: false, error: 'build_failed' }, loans: ok({ n: 2 }) }, { generated_at: LATER }));
  assert.deepEqual(m.docs.goals, { version: 1, fetchedAt: AT, data: { n: 1 } });
  assert.deepEqual(m.docs.loans, { version: 1, fetchedAt: LATER, data: { n: 2 } });
  assert.deepEqual(m.changed, ['loans']);
  assert.deepEqual(before.loans.data, { n: 1 }, 'the input is not modified');
});

test('a document in a newer shape is ignored, and so are strangers', () => {
  const before = L.mergeDocs({}, res({ goals: ok({ n: 1 }) })).docs;
  const m = L.mergeDocs(before, res({ goals: ok({ n: 2 }, 2), crystal_ball: ok({}), loans: ok(null), bills: ok([]) }));
  assert.deepEqual(m.docs, before);
  assert.deepEqual(m.changed, []);
});

test('an unknown docs_version changes nothing', () => {
  const before = L.mergeDocs({}, res({ goals: ok({ n: 1 }) })).docs;
  const m = L.mergeDocs(before, res({ goals: ok({ n: 2 }) }, { docs_version: 2 }));
  assert.equal(m.docs, before);
  assert.deepEqual(m.changed, []);
  assert.equal(m.support, 'old-phone');
  assert.equal(L.mergeDocs(before, { docs_version: 1 }).docs, before);
});

test('404: an older laptop has no documents, so none stay', () => {
  const before = L.mergeDocs({}, res({ goals: ok({ n: 1 }) })).docs;
  assert.deepEqual(L.mergeDocs(before, null), { docs: {}, changed: [], support: 'old-laptop' });
});

test('cached copies: round trip, and anything odd is dropped', () => {
  const doc = { version: 1, fetchedAt: AT, data: { goals: [] } };
  assert.deepEqual(L.parseCached('goals', JSON.stringify(doc)), doc);
  for (const raw of [null, '', '{', 'null', '[]', '"x"', JSON.stringify({ ...doc, version: 0 }),
    JSON.stringify({ ...doc, data: null }), JSON.stringify({ ...doc, fetchedAt: 5 })]) {
    assert.equal(L.parseCached('goals', raw), null, String(raw));
  }
});

test('screen state', () => {
  assert.equal(L.docState(true, false, true), 'ready');
  assert.equal(L.docState(false, false, false), 'loading');
  assert.equal(L.docState(false, true, true), 'loading');
  assert.equal(L.docState(false, true, false), 'missing');
  const titles = ['unknown', 'supported', 'old-laptop', 'old-phone'].map((s) => L.missingCopy(s).title);
  assert.equal(new Set(titles).size, 4);
});

test('every document has a supported version', () => {
  assert.equal(L.DOC_KEYS.length, 10);
  assert.ok(L.DOC_KEYS.join(',').length < 400, 'the laptop refuses longer lists');
});

test('a bill is settled only for the same due date', () => {
  const paid = { due_date: '2026-06-10', status: 'paid', basis: 'transactions', paid_amount: 50, paid_on: '2026-06-05' };
  const doc = { bills: { '1:credit_card': paid, '2:mortgage': { ...paid, status: 'not_seen' } } };
  const is = (id, due_date) => L.billIsSettled(L.billPayment(doc, { id, due_date }));
  assert.equal(is('1:credit_card', '2026-06-10'), true);
  assert.equal(is('1:credit_card', '2026-07-10'), false);
  assert.equal(is('2:mortgage', '2026-06-10'), false);
  assert.equal(is('3:credit_card', '2026-06-10'), false);
  assert.equal(L.billIsSettled(L.billPayment(null, { id: '1:credit_card', due_date: '2026-06-10' })), false);
  assert.equal(L.billIsSettled({ ...paid, status: 'minimum_met' }), true);
  assert.equal(L.billIsSettled({ ...paid, status: 'partial' }), false);
  assert.equal(L.billIsSettled({ ...paid, status: 'unknown' }), false);
});

const f = { money: (n) => `$${Math.round(n)}`, day: (iso) => iso.slice(5) };

const TODAY = '2026-06-30';
const item = (merchant, monthly_cost, over = {}) => ({
  merchant, monthly_cost, amount: monthly_cost, is_income: false, status: 'active', cadence: 'monthly',
  next_date: null, price_change: null, ...over });
const rec = (items, totals, counts) => S.recurringLine({ items, totals, counts }, f, TODAY);

test('summary lines: recurring leaves out what looks stopped, like its screen', () => {
  assert.equal(rec([item('A', 80), item('B', 20), item('Old', 40, { status: 'stale' })],
    { monthly_cost: 140, stale_monthly_cost: 40 }, { outflow: 3, stale: 1 }), '$100 a month · 2 items');
  assert.equal(rec([item('A', 80)], { monthly_cost: 80, stale_monthly_cost: 0 }, { outflow: 1, stale: 0 }), '$80 a month · 1 item');
  assert.equal(rec([item('Old', 40, { status: 'stale' })],
    { monthly_cost: 40, stale_monthly_cost: 40 }, { outflow: 1, stale: 1 }), 'Nothing active');
  assert.equal(rec([item('Pay', 900, { is_income: true })],
    { monthly_cost: 0, stale_monthly_cost: 0 }, { outflow: 0, stale: 0 }), 'Nothing found yet');
});

test('summary lines: cash flow drops a low point that is over', () => {
  const series = ['2026-06-29', '2026-06-30', '2026-07-01', '2026-07-02'].map((date, i) => (
    { date, balance: [80, 500, 450, 900][i], inflow: 0, outflow: 0 }));
  const flow = (low_point, s = series) => S.cashFlowLine({ forecast: { low_point, series: s, events: [], starting_cash: 500 } }, f, TODAY);
  assert.equal(flow({ date: '2026-07-01', balance: 450, delta: -50 }), 'Lowest $450 on 07-01');
  assert.equal(flow({ date: '2026-06-29', balance: 80, delta: -420 }), 'Lowest $450 on 07-01');
  assert.equal(flow(null, [series[1], series[3]]), 'Projected $900 on 07-02');
  assert.equal(flow(null, [series[0]]), 'Sync for a new forecast');
});

test('summary lines: the next payday adds up everyone paid that day', () => {
  const day = (date, name, amount) => ({ date, earner: name, name, amount, is_extra: false });
  const pay = (upcoming, next_payday = null, earners = [{ key: 'A', change: null, typical_net: 1 }]) => S.paychecksLine(
    { household: { next_payday }, upcoming, earners, other_income: [], recent: [], months: [] }, f, TODAY);
  assert.equal(pay([day('2026-06-29', 'A', 5), day('2026-07-03', 'A', 1000), day('2026-07-03', 'B', 700)]), 'Next 07-03 · $1700');
  assert.equal(pay([], { date: '2026-07-04', name: 'A', key: 'A', amount: 9 }), 'Next 07-04 · $9');
  assert.equal(pay([], { date: '2026-06-01', name: 'A', key: 'A', amount: 9 }), 'No payday expected soon');
  assert.equal(pay([], null, []), 'No regular paycheck found');
});

test('summary lines: loans say a year only when every loan is counted', () => {
  const doc = (balances, debt_free_date, excluded = []) => ({
    loans: balances.map((balance) => ({ balance })), summary: { totals: { debt_free_date }, excluded } });
  assert.equal(S.loansLine(doc([100, 50], '2031-02-01'), f), '$150 owed · done in 2031');
  assert.equal(S.loansLine(doc([100, 50], '2031-02-01', [{}]), f), '$150 owed');
  assert.equal(S.loansLine(doc([100, -30], null), f), '$100 owed', 'as the hero adds them up');
  assert.equal(S.loansLine(doc([], null), f), 'Nothing owed');
});

test('summary lines: a finished goal is not on track as well', () => {
  const g = (...goals) => S.goalsLine({ goals: goals.map(([reached, on_track]) => ({ reached, on_track })), counts: {} });
  assert.equal(g(), 'No goals yet');
  assert.equal(g([true, true], [false, true], [false, false]), '1 done · 1 on track · 1 behind');
  assert.equal(g([false, null], [false, null]), '2 goals');
});

test('summary lines: retirement says it is an example before any figure', () => {
  const d = { uses_default_inputs: true, inputs: { retirement_age: 65 }, summary: { projected_balance: 1000 } };
  assert.equal(S.retirementLine(d, f), 'Example, not your plan · $1000 at 65');
  assert.equal(S.retirementLine({ ...d, uses_default_inputs: false }, f), '$1000 at 65');
});

test('summary lines: investments and research', () => {
  const inv = (gain, value = 550) => S.performanceLine({ totals: {
    gain: 9999, value: 600, cash: 50, measured: gain == null ? null : { gain, value, cost_basis: 500, holdings_share: 1 } } }, f);
  assert.equal(inv(50), 'Up $50 (10%) unrealized');
  assert.equal(inv(-25), 'Down $25 (5.0%) unrealized');
  assert.equal(inv(50, 200), 'Up $50 (10%) unrealized, on part of it');
  assert.equal(inv(null), '$600');
  const tax = (until, net_realized, match_count = 1) => S.taxLine(
    { tax: { year: 2026, do_not_rebuy: until.map((u) => ({ until: u })), realized: { net_realized, match_count } } }, f, TODAY);
  assert.equal(tax(['2026-07-01'], 5), '1 ticker not to rebuy yet');
  assert.equal(tax(['2026-06-30', '2026-06-01'], 5), '$5 gained in 2026', 'closed windows, as on the screen');
  assert.equal(tax([], -30), '$30 lost in 2026');
  assert.equal(tax([], 0), 'Even on sales in 2026');
  assert.equal(tax([], 0, 0), 'No sales in 2026');
  const r = (active, total, held) => S.researchLine({ active, counts: { total, held } });
  assert.equal(r(null, 0, 0), 'Nothing set up');
  assert.equal(r('x', 0, 0), 'No alerts');
  assert.equal(r('x', 1, 0), '1 alert');
  assert.equal(r('x', 9, 2), '9 alerts · 2 on what you own');
});

console.log(failures ? `\n${failures} FAILED` : '\nALL PASS');
process.exit(failures ? 1 : 0);
