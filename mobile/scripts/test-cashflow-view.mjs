/**
 * Unit tests for src/cashflow/forecast.ts, calendar.ts and
 * src/paychecks/view.ts. Plain Node, from mobile/:
 *   node scripts/test-cashflow-view.mjs
 * All names and amounts are made up.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';

registerHooks({
  resolve: (spec, ctx, next) =>
    next(/^\.\.?\//.test(spec) && !/\.\w+$/.test(spec) ? `${spec}.ts` : spec, ctx),
});
const F = await import('../src/cashflow/forecast.ts');
const C = await import('../src/cashflow/calendar.ts');
const P = await import('../src/paychecks/view.ts');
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

const TODAY = '2026-06-10'; // a Wednesday
const ev = (date, label, amount, direction = 'out') => ({ date, label, amount, direction, category: null });
/** A forecast from daily balances, starting on `from`. */
const doc = (balances, { events = [], from = TODAY, low_point = null, days = [] } = {}) => ({
  forecast: {
    days: balances.length - 1, starting_cash: 1000, everyday_spend_per_day: 0, everyday_spend_basis: '', low_point, events,
    series: balances.map((balance, i) => ({ date: addDays(from, i), balance, inflow: 1, outflow: 2 })),
  },
  calendar: { days },
});

test('weekdays and week starts, across a month and a year', () => {
  assert.equal(F.weekdayOf(TODAY), 3);
  assert.equal(F.weekStart(TODAY, 0), '2026-06-07');
  assert.equal(F.weekStart(TODAY, 1), '2026-06-08');
  assert.equal(F.weekStart(TODAY, 6), '2026-06-06');
  assert.equal(F.weekStart('2026-06-07', 0), '2026-06-07');
  assert.equal(F.weekStart('2027-01-01', 1), '2026-12-28');
});

test('low point: the laptop\'s own when fresh', () => {
  const v = F.forecastView(doc([900, 700, 950], { low_point: { date: '2026-06-11', balance: 700, delta: -300 } }), TODAY, 0);
  assert.deepEqual(v.low, { date: '2026-06-11', balance: 700, delta: -300 });
  assert.deepEqual([v.fresh, v.start, v.end.balance, v.negative, v.totalIn, v.totalOut], [true, 1000, 950, false, 3, 6]);
});

test('no low point when the balance only rises', () => {
  const v = F.forecastView(doc([1001, 1100, 1200]), TODAY, 0);
  assert.equal(v.low, null);
  assert.equal(v.negative, false);
});

test('below zero is flagged', () => {
  const low_point = { date: '2026-06-11', balance: -5, delta: -1005 };
  assert.equal(F.forecastView(doc([500, -5, 20], { low_point }), TODAY, 0).negative, true);
});

test('an older copy starts from today and forgets a low point that is over', () => {
  const v = F.forecastView(doc([800, 100, 900, 850, 950], {
    from: '2026-06-08', low_point: { date: '2026-06-09', balance: 100, delta: -900 }, events: [ev('2026-06-09', 'Old', 5)],
  }), TODAY, 0);
  assert.equal(v.fresh, false);
  assert.equal(v.start, 900);
  assert.deepEqual(v.low, { date: '2026-06-11', balance: 850, delta: -50 });
  assert.deepEqual(v.weeks, []);
  assert.deepEqual(F.forecastView(doc([1, 2], { from: '2026-01-01' }), TODAY, 0).points, []);
});

test('events by week, with the balance at the end of each', () => {
  const events = [ev('2026-06-22', 'C', 30), ev('2026-06-13', 'A', 10), ev('2026-06-14', 'Pay', 100, 'in'), ev('2026-06-14', 'B', 20)];
  const v = F.forecastView(doc(Array.from({ length: 14 }, (_, i) => i), { events }), TODAY, 0);
  assert.deepEqual(v.weeks.map((w) => [w.label, w.events.map((e) => e.label), w.inflow, w.outflow, w.balance, w.balanceOn]), [
    ['This week', ['A'], 0, 10, 3, '2026-06-13'],
    ['Next week', ['Pay', 'B'], 100, 20, 10, '2026-06-20'],
    ['Jun 21 – 27', ['C'], 0, 30, 13, '2026-06-23'],
  ]);
  // The 14th is a Sunday: with Monday first it ends this week instead.
  assert.deepEqual(F.forecastView(doc([1, 2], { events }), TODAY, 1).weeks.map((w) => w.events.length), [3, 1]);
  assert.equal(F.forecastView(doc([1], { events: [ev('2026-06-29', 'D', 1)] }), TODAY, 0).weeks[0].label, 'Jun 28 – Jul 4');
});

test('the marker sits inside the chart, lowest at the bottom', () => {
  const points = [{ date: '2026-06-10', balance: 10 }, { date: '2026-06-11', balance: 0 }, { date: '2026-06-14', balance: 20 }];
  const m = F.markerAt(points, '2026-06-11', 400, 170);
  assert.equal(m.x, 100);
  assert.ok(m.y > 150 && m.y <= 162, String(m.y));
  assert.equal(F.markerAt(points, '2026-07-01', 400, 170), null);
  assert.equal(F.markerAt(points, '2026-06-11', 0, 170), null);
});

test("the marker uses LineChart's own scales", () => {
  // markerAt() repeats the chart's maths. If one of these lines changes in
  // LineChart, change markerAt() with it, then this test.
  const chart = readFileSync(new URL('../src/charts/LineChart.tsx', import.meta.url), 'utf8');
  for (const line of [
    'const PAD_TOP = 8;',
    'const PAD_BOTTOM = 8;',
    'const dom = nice ?? fitDomain(range.min, range.max, opts);',
    'const edge = p.showEndDot ? DOT_BOX / 2 : 0;',
    'const left = inset;',
    'const plotRight = Math.max(left + 1, width - inset - gutter);',
    'const sx = linearScale(xr.min, xr.max, left, Math.max(left + 1, plotRight - edge));',
    'const sy = linearScale(dom.min, dom.max, height - PAD_BOTTOM, PAD_TOP);',
  ]) assert.ok(chart.includes(line), line);
  const pane = readFileSync(new URL('../src/cashflow/ForecastPane.tsx', import.meta.url), 'utf8');
  const props = /<LineChart([\s\S]*?)\/>/.exec(pane)[1];
  for (const p of ['yAxis', 'inset', 'showEndDot', 'includeZero']) assert.ok(!props.includes(p), p);
});

const grid = (month, first) => C.monthView(month, TODAY, first, [], []);
test('grid: every day once, padded to whole weeks', () => {
  for (const [month, days] of [['2026-02', 28], ['2028-02', 29], ['2026-06', 30], ['2026-08', 31], ['2027-01', 31]]) {
    for (let first = 0; first < 7; first++) {
      const v = grid(month, first);
      assert.ok(v.weeks.every((w) => w.length === 7));
      assert.ok(v.weeks.every((w) => w.some(Boolean)), 'no blank week');
      assert.equal(v.weeks.flat().filter(Boolean).length, days);
      v.weeks.forEach((w) => w.forEach((d, i) => d && assert.equal(F.weekdayOf(d.date), (i + first) % 7)));
    }
  }
  assert.equal(grid('2026-02', 0).weeks.length, 4); // starts on a Sunday
  assert.equal(grid('2026-02', 1).weeks.length, 5);
});

const row = (date, amount, over = {}) => ({ id: 1, date, name: 'Shop', category: 'Misc', amount, is_refund: 0, pending: 0, ...over });
test('actual up to today, expected from today', () => {
  const v = C.monthView('2026-06', TODAY, 0,
    [row('2026-06-02', 40), row('2026-06-02', -500), row('2026-06-03', -15, { is_refund: 1 }), row('2026-06-12', 99)],
    [ev('2026-06-02', 'Past', 7), ev(TODAY, 'Now', 60), ev('2026-06-20', 'Later', 200), ev('2026-06-20', 'Pay', 900, 'in')]);
  const at = (d) => v.days[d - 1];
  assert.deepEqual([at(2).actualIn, at(2).actualOut, at(2).expected.length], [500, 40, 0]);
  assert.deepEqual([at(3).actualIn, at(3).actualOut], [0, -15], 'a refund is less spending, not income');
  assert.equal(at(12).actual.length, 0);
  assert.deepEqual([at(10).when, at(10).expectedOut, at(20).expectedIn, at(20).expectedOut], ['today', 60, 900, 200]);
  assert.deepEqual([v.actualIn, v.actualOut, v.expectedIn, v.expectedOut], [500, 25, 900, 260]);
});

test("today's bill isn't counted twice once it has gone through", () => {
  const expected = [ev(TODAY, 'Bill', 100), ev(TODAY, 'Bill', 100)];
  const left = (actual) => C.monthView('2026-06', TODAY, 0, actual, expected).days[9].expected.length;
  assert.equal(left([]), 2);
  assert.equal(left([row(TODAY, 102)]), 1);
  assert.equal(left([row(TODAY, -100)]), 2);
  assert.equal(left([row(TODAY, 150)]), 2);
});

test('expected events: the forecast first, the calendar for the days after it', () => {
  const days = [{ date: '2026-06-11', events: [ev('', 'Twice', 1)] }, { date: '2026-06-13', events: [ev('', 'Tail', 2)] }];
  const d = doc([1, 2, 3], { events: [ev('2026-06-09', 'Gone', 1), ev('2026-06-11', 'Twice', 1)], days });
  assert.deepEqual(C.expectedEvents(d, TODAY).map((e) => [e.date, e.label]), [['2026-06-11', 'Twice'], ['2026-06-13', 'Tail']]);
});

test('first day shown', () => {
  assert.equal(C.defaultDay(grid('2026-06', 0), TODAY), TODAY);
  assert.equal(C.defaultDay(grid('2026-07', 0), TODAY), '2026-07-01');
  assert.equal(C.defaultDay(C.monthView('2026-07', TODAY, 0, [], [ev('2026-07-09', 'X', 1)]), TODAY), '2026-07-09');
});

test('spoken days', () => {
  const money = (n) => `$${n}`;
  const v = C.monthView('2026-06', TODAY, 0, [row(TODAY, 40), row('2026-06-01', -9, { is_refund: 1 })], [ev('2026-06-16', 'B', 120)]);
  assert.equal(C.daySpoken(v.days[15], money), 'Tuesday the 16th, expected out $120');
  assert.equal(C.daySpoken(v.days[9], money), 'Wednesday the 10th, today, spent $40');
  assert.equal(C.daySpoken(v.days[0], money), 'Monday the 1st, refunded $9');
  assert.equal(C.daySpoken(v.days[1], money), 'Tuesday the 2nd, nothing');
  assert.deepEqual([3, 11, 12, 13, 21, 22, 30].map(C.ordinal), ['3rd', '11th', '12th', '13th', '21st', '22nd', '30th']);
  assert.equal(C.dayTitle('2026-12-22'), 'Tuesday, December 22');
});

test('first weekday: the owner\'s choice, then the region', () => {
  const by = (l) => C.firstWeekday(undefined, l);
  assert.deepEqual(['en_US', 'en-GB', 'de_DE', 'pt_BR', 'ar_EG', 'zh-Hans_CN', 'zh-Hant-TW', 'en', '', null].map(by),
    [0, 1, 1, 0, 6, 1, 0, 0, 0, 0]);
  assert.equal(by('en_US@fw=mon'), 1);
  assert.equal(by('en-GB-u-fw-sun'), 0);
  assert.equal(C.firstWeekday({ gregorian: 2 }, 'en_US'), 1);
  assert.equal(C.firstWeekday({ gregorian: 1 }, 'en_GB'), 0);
  assert.equal(C.firstWeekday({ gregorian: 9 }, 'en_GB'), 1);
});

// ---- paychecks
const earner = { key: 'a', name: 'Alex', payer: 'Example Co', typical_net: 1000, change: null };
const pay = (date, amount = 1000, over = {}) => ({ date, earner: 'a', name: 'Alex', amount, is_extra: false, ...over });
const month = (m, period, over = {}) => ({
  month: m, label: m, period, paycheck_count: 2, expected_total: 2000, received_total: 0, is_extra_month: false, ...over });
const pdoc = (over = {}) => ({
  household: { next_payday: null }, earners: [earner], upcoming: [], recent: [], months: [], other_income: [], ...over });

test('paychecks: nothing at all, and other income alone', () => {
  assert.equal(P.paychecksView(pdoc({ earners: [] }), TODAY).empty, true);
  const v = P.paychecksView(pdoc({ earners: [], other_income: [{}], months: [month('2026-06', 'current')] }), TODAY);
  assert.deepEqual([v.empty, v.next, v.bars], [false, null, []]);
});

test('paychecks: the next payday adds up everyone paid that day and skips past ones', () => {
  const v = P.paychecksView(pdoc({
    household: { next_payday: { date: '2026-06-05', name: 'Alex', amount: 1000 } },
    upcoming: [pay('2026-06-05'), pay('2026-06-12'), pay('2026-06-12', 500, { earner: 'b', name: 'Sam' }), pay('2026-06-19')],
  }), TODAY);
  assert.deepEqual([v.next.date, v.next.total, v.next.pays.map((p) => p.name)], ['2026-06-12', 1500, ['Alex', 'Sam']]);
  assert.equal(v.upcoming.length, 3);
  assert.equal(P.paychecksView(pdoc({ upcoming: [pay('2026-06-05')] }), TODAY).next, null);
  const later = { date: '2026-10-01', name: 'Alex', amount: 9 };
  assert.equal(P.paychecksView(pdoc({ household: { next_payday: later } }), TODAY).next.total, 9);
});

test('paychecks: past months count what arrived, later ones what should', () => {
  const months = [month('2026-05', 'past', { received_total: 1900 }), month('2026-06', 'current', { received_total: 900 }),
    ...Array.from({ length: 12 }, (_, i) => month(`2027-${String(i + 1).padStart(2, '0')}`, 'future'))];
  const { bars } = P.paychecksView(pdoc({ months }), TODAY);
  assert.equal(bars.length, 12);
  assert.deepEqual(bars.slice(0, 3).map((b) => [b.short, b.value, b.actual, b.received]),
    [['May', 1900, true, 1900], ['Jun', 2000, false, 900], ['Jan', 2000, false, 0]]);
});

test('paychecks: variance against the usual amount of the time', () => {
  const change = { previous_per_check: 900, since: '2026-05-01' };
  const of = (date, amount, c = null) => P.variance({ date, amount }, { typical_net: 1000, change: c });
  assert.deepEqual([of(TODAY, 1005), of(TODAY, 1050), of(TODAY, 900)], [null, 50, -100]);
  assert.equal(of('2026-04-17', 900, change), null);
  assert.equal(of('2026-05-01', 900, change), -100);
  assert.equal(of('2026-04-17', 900, { ...change, since: null }), -100);
  const v = P.paychecksView(pdoc({ recent: [pay(TODAY, 950), pay(TODAY, 5, { earner: 'gone', name: 'Kim' })] }), TODAY);
  assert.deepEqual(v.recent.map((r) => [r.payer, r.variance]), [['Example Co', -50], ['Kim', null]]);
});

console.log(failures ? `\n${failures} FAILED` : '\nALL PASS');
process.exit(failures ? 1 : 0);
