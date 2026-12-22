/**
 * Unit tests for src/recurring/view.ts and when.ts. Plain Node, from mobile/:
 *   node scripts/test-recurring-view.mjs
 * All names and amounts are made up.
 */
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

registerHooks({
  resolve: (spec, ctx, next) =>
    next(/^\.\.?\//.test(spec) && !/\.\w+$/.test(spec) ? `${spec}.ts` : spec, ctx),
});
const { recurringView, percent, OTHER } = await import('../src/recurring/view.ts');
const { relativeDay, cadenceLabel } = await import('../src/recurring/when.ts');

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
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-6, `${a} is not ${b}`);

const TODAY = '2026-06-10';
const PER_YEAR = { weekly: 52, monthly: 12, quarterly: 4, annual: 1 };
const item = (merchant, amount, over = {}) => {
  const cadence = over.cadence ?? 'monthly';
  const annual_cost = amount * PER_YEAR[cadence];
  return {
    merchant, amount, cadence, annual_cost, monthly_cost: annual_cost / 12, latest_amount: amount,
    is_income: false, status: 'active', next_date: '2026-07-01', last_date: '2026-06-01', price_change: null, ...over,
  };
};
const doc = (items) => {
  const out = items.filter((i) => !i.is_income);
  const sum = (xs) => xs.reduce((s, i) => s + i.monthly_cost, 0);
  const stale = out.filter((i) => i.status === 'stale');
  return {
    items,
    totals: { monthly_cost: sum(out), stale_monthly_cost: sum(stale) },
    counts: { outflow: out.length, stale: stale.length },
  };
};
const view = (items) => recurringView(doc(items), TODAY);
const names = (items) => items.map((i) => i.merchant);

test('the count covers bills past the 100 the laptop lists', () => {
  const d = doc([item('A', 10), item('B', 5)]);
  assert.equal(recurringView({ ...d, counts: { outflow: 120, stale: 8 } }, TODAY).activeCount, 112);
});

test('empty, and income alone counts as empty', () => {
  const v = view([]);
  assert.equal(v.empty, true);
  assert.deepEqual([v.groups, v.shares, v.soon, v.changes, v.stopped], [[], [], [], [], []]);
  assert.equal(view([item('Payer', 1000, { is_income: true })]).empty, true);
});

test('the headline leaves out what stopped', () => {
  const v = view([item('A', 30), item('B', 20, { status: 'stale', next_date: null }), item('C', 120, { cadence: 'annual' })]);
  near(v.monthly, 40);
  near(v.annual, 480);
  near(v.stoppedMonthly, 20);
  assert.equal(v.activeCount, 2);
  assert.deepEqual(names(v.stopped), ['B']);
});

test('groups by cadence, by monthly cost, and drops empty ones', () => {
  const v = view([item('Low', 5), item('High', 50), item('W', 10, { cadence: 'weekly' }), item('Q', 30, { cadence: 'quarterly' })]);
  assert.deepEqual(v.groups.map((g) => [g.key, names(g.items)]), [['monthly', ['High', 'Low']], ['other', ['W', 'Q']]]);
  near(v.groups[0].monthly, 55);
});

test('next 7 days: today to day 7, soonest first', () => {
  const v = view([
    item('Late', 1, { next_date: '2026-06-09' }), item('Eighth', 1, { next_date: '2026-06-18' }),
    item('Seventh', 2, { next_date: '2026-06-17' }), item('Now', 3, { next_date: TODAY }),
    item('Gone', 9, { next_date: null, status: 'stale' }), item('Pay', 9, { next_date: TODAY, is_income: true }),
  ]);
  assert.deepEqual(names(v.soon), ['Now', 'Seventh']);
  assert.equal(v.soonTotal, 5);
});

test('price changes are per month, largest first, active bills only', () => {
  const ch = (old_amount, new_amount) => ({ price_change: { old_amount, new_amount, since: '2026-05-01' } });
  const v = view([
    item('Year', 120, { cadence: 'annual', ...ch(96, 120) }), item('Up', 15, ch(12, 15)), item('Down', 10, ch(20, 10)),
    item('Same', 10, ch(10, 10)), item('Old', 10, { status: 'stale', ...ch(5, 10) }),
  ]);
  assert.deepEqual(v.changes.map((c) => c.item.merchant), ['Down', 'Up', 'Year']);
  near(v.changes[0].perMonth, -10);
  near(v.changes[2].perMonth, 2);
});

test('shares add up to one, with the rest combined', () => {
  const v = view(Array.from({ length: 9 }, (_, i) => item(`M${i}`, 10 + i)));
  assert.equal(v.shares.length, 6);
  assert.equal(v.shares[5].key, OTHER);
  near(v.shares.reduce((s, x) => s + x.share, 0), 1);
  assert.equal(view(Array.from({ length: 6 }, (_, i) => item(`M${i}`, 10))).shares.some((s) => s.key === OTHER), false);
});

test('labels', () => {
  assert.deepEqual([0.004, 0.25, 0].map(percent), ['under 1%', '25%', '0%']);
  const on = ['2026-06-10', '2026-06-11', '2026-06-16', '2026-06-09', '2026-06-01'];
  assert.deepEqual(on.map((d) => relativeDay(d, TODAY)), ['today', 'tomorrow', 'in 6 days', 'yesterday', '9 days ago']);
  assert.equal(relativeDay('2026-11-02', '2026-10-31'), 'in 2 days');
  assert.equal(cadenceLabel('annual'), 'Yearly');
  assert.equal(cadenceLabel('lunar'), 'lunar');
});

console.log(failures ? `\n${failures} FAILED` : '\nALL PASS');
process.exit(failures ? 1 : 0);
