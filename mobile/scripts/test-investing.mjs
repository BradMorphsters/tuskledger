/**
 * Unit tests for src/investing/view.ts. Plain Node, from mobile/:
 *   node scripts/test-investing.mjs
 * All names, tickers and amounts are made up.
 */
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

// The app's imports have no file extension; Metro adds it, Node doesn't.
registerHooks({
  resolve: (spec, ctx, next) =>
    next(/^\.\.?\//.test(spec) && !/\.\w+$/.test(spec) ? `${spec}.ts` : spec, ctx),
});
const V = await import('../src/investing/view.ts');
const { addDays } = await import('../src/spending/months.ts');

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

const TODAY = '2026-06-30';
const day = (iso) => iso.slice(5);
const measured = (o = {}) => ({ value: 600, cost_basis: 500, gain: 100, gain_pct: 20, holdings_share: 0.9, ...o });

test('measured gain and what it covers', () => {
  assert.deepEqual(V.gainView(measured(), { value: 1100, cash: 100 }), { gain: 100, pct: 0.2, coverage: 0.6 });
  assert.equal(V.gainView(null, { value: 1100, cash: 100 }), null);
  assert.equal(V.gainView(measured({ cost_basis: 0 }), { value: 1100, cash: 100 }).pct, null);
});

test('coverage without a total falls back, stays in range, or is unknown', () => {
  const nothing = { value: 100, cash: 100 };
  assert.equal(V.gainView(measured(), nothing).coverage, 0.9);
  assert.equal(V.gainView(measured({ holdings_share: null }), nothing).coverage, null);
  assert.equal(V.gainView(measured(), { value: 300, cash: 0 }).coverage, 1);
  assert.equal(V.isPartial(null), false);
  assert.equal(V.isPartial(1), false);
  assert.equal(V.isPartial(0.6), true);
});

const daily = (n) => Array.from({ length: n + 1 }, (_, i) => ({ date: addDays(TODAY, i - n), value: 1000 + i }));

test('value history is cleaned and sorted', () => {
  assert.deepEqual(V.cleanValues([]), []);
  assert.deepEqual(V.cleanValues(null), []);
  const got = V.cleanValues([
    { date: '2026-06-02', value: 2 }, { date: '2026-06-01', value: 1 },
    { date: '2026-06-03', value: null }, { date: 'junk', value: 3 },
  ]);
  assert.deepEqual(got.map((p) => p.value), [1, 2]);
});

test('ranges are offered only as far as the history reaches', () => {
  assert.deepEqual(V.valueRanges([]), []);
  assert.deepEqual(V.valueRanges(daily(0)), []);
  assert.deepEqual(V.valueRanges(daily(10)), ['All']);
  assert.deepEqual(V.valueRanges(daily(32)), ['1M']);
  assert.deepEqual(V.valueRanges(daily(60)), ['1M', 'All']);
  assert.deepEqual(V.valueRanges(daily(91)), ['1M', '3M']);
  assert.deepEqual(V.valueRanges(daily(200)), ['1M', '3M', 'All']);
  assert.deepEqual(V.valueRanges(daily(364)), ['1M', '3M', '1Y']);
});

test('a range starts where it says', () => {
  const p = daily(200);
  assert.equal(V.sliceValues(p, '1M')[0].date, addDays(TODAY, -30));
  assert.equal(V.sliceValues(p, 'All').length, 201);
  assert.deepEqual(V.sliceValues(p, '1Y'), []);
  assert.deepEqual(V.sliceValues([], 'All'), []);
});

const rebuy = (ticker, until, o = {}) => ({ ticker, until, days_left: 99, loss: 10, accounts: ['One'], estimated: false, ...o });
const harvest = (ticker, ok_on, o = {}) => ({ ticker, ok_on, days_left: 99, unrealized_loss: 5, accounts: [], estimated: false, ...o });
const tax = (a = [], b = []) => ({ do_not_rebuy: a, cannot_harvest_yet: b });

test('wash-sale windows: soonest first, counted from today, closed ones gone', () => {
  const t = tax(
    [rebuy('AAA', '2026-07-20'), rebuy('BBB', '2026-06-30'), rebuy('CCC', '2026-06-01')],
    [harvest('DDD', '2026-07-01'), harvest('AAA', '2026-07-20'), harvest('EEE', null)],
  );
  const got = V.watchItems(t, TODAY);
  assert.deepEqual(got.map((w) => [w.ticker, w.kind, w.daysLeft]), [
    ['DDD', 'harvest', 1], ['AAA', 'rebuy', 20], ['AAA', 'harvest', 20],
  ]);
  assert.deepEqual(V.watchItems(tax(), TODAY), []);
  assert.deepEqual(V.watchItems({}, TODAY), []);
});

test('days cross a year end', () => {
  assert.equal(V.watchItems(tax([rebuy('AAA', '2027-01-14')]), '2026-12-21')[0].daysLeft, 24);
});

test('one holding: matched by ticker, whatever its case', () => {
  const t = tax([rebuy('AAA', '2026-07-20')], [harvest('BBB', '2026-07-01')]);
  assert.equal(V.watchFor(t, ' aaa ', TODAY).length, 1);
  assert.equal(V.watchFor(t, 'ZZZ', TODAY).length, 0);
  for (const none of ['', '—', null, undefined]) assert.equal(V.watchFor(t, none, TODAY).length, 0);
  assert.deepEqual(V.watchFor(null, 'AAA', TODAY), []);
});

test('constraints in words', () => {
  const [d, a] = V.watchItems(tax([rebuy('AAA', '2026-07-20')], [harvest('DDD', '2026-07-01')]), TODAY);
  assert.equal(V.watchHeadline(a, day), "Don't rebuy until 07-20");
  assert.equal(V.watchHeadline(d, day), "Can't harvest this loss yet");
  assert.match(V.watchReason(d, day), /^Bought recently.*before 07-01/);
  assert.match(V.watchReason({ ...a, estimated: true }, day), /estimate/);
  assert.match(V.watchReason({ ...d, estimated: true }, day), /estimate/);
  assert.equal(V.daysText(1), '1 day left');
  assert.equal(V.daysText(20), '20 days left');
});

test('rates', () => {
  assert.equal(V.rateText(0.0425), '4.25%');
  assert.equal(V.rateText(0.22), '22%');
  assert.equal(V.rateText(0), '0%');
  assert.equal(V.rateText(null), '—');
});

test('the tax estimate says whose rates it uses', () => {
  const rates = { ordinary: 0.2, long_term: 0.1, state: 0.04 };
  const mine = { uses_default_rates: false, rates };
  const theirs = { uses_default_rates: true, rates };
  assert.equal(V.taxEstimateNote(theirs), 'At default rates, not yours');
  assert.doesNotMatch(V.taxEstimateNote(mine), /default/);
  assert.match(V.taxRatesText(theirs), /^Default rates used: 20% ordinary income, 10% long-term gains, 4% state\./);
  assert.equal(V.taxRatesText(mine), 'Your rates from the laptop: 20% ordinary income, 10% long-term gains, 4% state.');
});

test('the retirement-account warning goes once the laptop leaves them out', () => {
  assert.match(V.taxScopeNote({ year: 2026 }), /every linked account/);
  assert.match(V.taxScopeNote({ year: 2026, excludes_tax_advantaged: false }), /every linked account/);
  assert.equal(V.taxScopeNote({ year: 2026, excludes_tax_advantaged: true }), null);
  assert.match(V.taxScopeNote({ year: 2026, excludes_tax_advantaged: true, excluded_account_count: 2 }), /^Leaves out 2 /);
});

test('the summary counts open windows only, and leaves the document alone', () => {
  const d = { tax: tax([rebuy('AAA', '2026-07-20'), rebuy('BBB', TODAY)]) };
  assert.deepEqual(V.withOpenWindows(d, TODAY).tax.do_not_rebuy.map((w) => w.ticker), ['AAA']);
  assert.equal(d.tax.do_not_rebuy.length, 2);
});

test('alerts are grouped by severity in the given order', () => {
  const a = (ticker, severity) => ({ ticker, severity });
  const g = V.alertGroups([a('AAA', 'high'), a('BBB', 'low'), a('CCC', 'high')]);
  assert.deepEqual(g.map((x) => [x.label, x.alerts.map((y) => y.ticker)]), [['High', ['AAA', 'CCC']], ['Low', ['BBB']]]);
  assert.deepEqual(V.alertGroups([]), []);
  assert.deepEqual(V.alertGroups(null), []);
});

test('alert titles, with a readable fallback', () => {
  assert.equal(V.alertTitle('stale'), 'Research past its review date');
  assert.equal(V.alertTitle('some_new_kind'), 'Some new kind');
  assert.equal(V.alertTitle(''), 'Note');
  assert.equal(V.alertTitle(null), 'Note');
  assert.equal(V.isLong('x'.repeat(80), 1), false);
  assert.equal(V.isLong('x'.repeat(80), 1.5), true);
});

test('tickers find their largest holding', () => {
  const m = V.holdingsByTicker([{ id: 7, ticker: 'AAA' }, { id: 8, ticker: 'aaa' }, { id: 9, ticker: '' }]);
  assert.equal(V.holdingFor(m, 'aaa'), 7);
  assert.equal(V.holdingFor(m, 'BBB'), null);
  assert.equal(V.holdingFor(m, null), null);
  assert.equal(V.holdingFor(null, 'AAA'), null);
});

test('sparklines: last 30 points, 5 known, holes kept', () => {
  const s = V.accountSparks({
    dates: [],
    accounts: [
      { account_id: 1, balances: Array.from({ length: 40 }, (_, i) => i) },
      { account_id: 2, balances: [null, null, 1, 2, null, 3, 4, 5] },
      { account_id: 3, balances: [null, 1, 2, 3, 4] },
      { account_id: 4, balances: [] },
    ],
  });
  assert.deepEqual([...s.keys()], [1, 2]);
  assert.equal(s.get(1).length, 30);
  assert.equal(s.get(1)[0], 10);
  assert.deepEqual(s.get(2), [1, 2, null, 3, 4, 5]);
  assert.equal(V.accountSparks(null).size, 0);
  assert.equal(V.accountSparks({ dates: [], accounts: [] }).size, 0);
});

console.log(failures ? `\n${failures} FAILED` : '\nALL PASS');
process.exit(failures ? 1 : 0);
