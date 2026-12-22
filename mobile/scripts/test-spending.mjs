/**
 * Unit tests for the Spending tab's pure modules (src/spending/*.ts),
 * including every SQL builder run against an in-memory SQLite.
 *
 * Not jest — plain Node. Run from the mobile/ dir:
 *   node scripts/test-spending.mjs
 * Needs Node >= 22.18 (TS types are stripped on import; node:sqlite).
 *
 * All data here is synthetic.
 */
import { registerHooks } from 'node:module';
import { DatabaseSync } from 'node:sqlite';

// The app's imports have no file extension; Metro adds it, Node doesn't.
registerHooks({
  resolve: (spec, ctx, next) =>
    next(/^\.\.?\//.test(spec) && !/\.\w+$/.test(spec) ? `${spec}.ts` : spec, ctx),
});
const M = await import('../src/spending/months.ts');
const S = await import('../src/spending/sql.ts');
const F = await import('../src/spending/filters.ts');
const B = await import('../src/spending/breakdown.ts');
const R = await import('../src/spending/recurring.ts');
const { routeExtras, withExtras } = await import('../src/spending/routes.ts');

let failures = 0;
let passes = 0;
function eq(label, got, want) {
  const [g, w] = [JSON.stringify(got), JSON.stringify(want)];
  if (g === w) passes++;
  else {
    failures++;
    console.log(`FAIL  ${label}: got ${g}, want ${w}`);
  }
}

// ── Months ────────────────────────────────────────────────────────────
eq('add across a year', [M.addMonths('2026-12', 1), M.addMonths('2026-01', -1), M.addMonths('2026-03', -15)],
  ['2027-01', '2025-12', '2024-12']);
eq('months between', M.monthsBetween('2025-11', '2026-02'), 3);
eq('month lengths', ['2026-02', '2028-02', '2026-04', '2026-12'].map(M.daysInMonth), [28, 29, 30, 31]);
eq('bounds', M.monthBounds('2026-12'), { since: '2026-12-01', until: '2027-01-01' });
eq('add days over a clock change', M.addDays('2026-03-07', 2), '2026-03-09');
eq('days between', M.daysBetween('2026-02-27', '2026-03-02'), 3);
eq('local today', M.localToday(new Date(2026, 0, 5, 23, 59)), '2026-01-05');
eq('labels', [M.fullMonth('2026-10'), M.shortMonth('2026-01')], ['October 2026', 'Jan']);
eq('isMonth', ['2026-10', '2026-13', '2026-1', null].map(M.isMonth), [true, false, false, false]);
eq('window: current', M.monthWindow('2026-12', '2026-12', 6),
  ['2026-07', '2026-08', '2026-09', '2026-10', '2026-11', '2026-12']);
eq('window: same page', M.monthWindow('2026-07', '2026-12', 6)[5], '2026-12');
eq('window: previous page', M.monthWindow('2026-06', '2026-12', 6)[5], '2026-06');

// ── Comparisons ───────────────────────────────────────────────────────
const rows = [
  { month: '2026-08', amount: 900, toDay: 600 },
  { month: '2026-09', amount: 1000, toDay: 700 },
  { month: '2026-10', amount: 1100, toDay: 500 },
  { month: '2026-11', amount: 1200, toDay: 800 },
  { month: '2026-12', amount: 1000, toDay: 1000 },
];
{
  const c = M.compareMonth(rows, '2026-12', '2026-12-21', '2026-08');
  eq('running month vs previous, same days', c.previous, { month: '2026-11', amount: 800, delta: 200 });
  eq('running month vs average', [c.average.months, Math.round(c.average.amount), Math.round(c.average.delta)], [3, 667, 333]);
  eq('partial', [c.partial, c.day], [true, 21]);
  eq('period label', M.comparedPeriod('2026-11', c), 'Nov 1–21');
}
{
  const c = M.compareMonth(rows.map((r) => ({ ...r, toDay: r.amount })), '2026-10', '2026-12-21', '2026-09');
  eq('finished month uses whole months', [c.partial, c.day, c.previous.delta], [false, 31, 100]);
  eq('one known month is no average', c.average, null);
  eq('full label', M.comparedPeriod('2026-09', c), 'September');
}
eq('nothing before the first month', M.compareMonth(rows, '2026-08', '2026-12-21', '2026-08').previous, null);
eq('a month without rows is zero', M.compareMonth([rows[4]], '2026-12', '2026-12-21', '2026-10').previous,
  { month: '2026-11', amount: 0, delta: 1000 });
eq('label clamps to a short month', M.comparedPeriod('2026-02', { partial: true, day: 30 }), 'Feb 1–28');
const win = M.monthWindow('2026-12', '2026-12', 6);
const vals = M.monthValues(rows, win, '2026-08', '2026-12');
eq('bars: unknown month is empty', vals, [null, 900, 1000, 1100, 1200, 1000]);
eq('bar average skips the running month', M.finishedAverage(vals, win, '2026-12'), 1050);
eq('no average of one', M.finishedAverage([5, 6], ['2026-11', '2026-12'], '2026-12'), null);

// ── A small mirror ────────────────────────────────────────────────────
const db = new DatabaseSync(':memory:');
db.exec(`
  CREATE TABLE accounts (id INTEGER PRIMARY KEY, name TEXT, custom_name TEXT, status TEXT);
  CREATE TABLE transactions (id INTEGER PRIMARY KEY, account_id INTEGER, name TEXT, merchant_name TEXT,
    amount REAL, date TEXT, pending INTEGER DEFAULT 0, category TEXT, custom_category TEXT,
    is_transfer INTEGER DEFAULT 0, is_refund INTEGER DEFAULT 0, notes TEXT);
  CREATE TABLE budget_categories (id INTEGER PRIMARY KEY, budget_id INTEGER, category TEXT, limit_amount REAL);
  INSERT INTO accounts VALUES (1, 'Checking', 'Everyday', 'active'), (2, 'Card', NULL, 'active');
  INSERT INTO budget_categories VALUES (1, 7, 'Food', 50), (2, 7, 'Shopping', 100), (3, 7, 'Fun', 0);
`);
const insert = db.prepare(`INSERT INTO transactions
  (id, account_id, name, merchant_name, amount, date, pending, category, custom_category, is_transfer, is_refund)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
[
  [1, 1, 'PAYROLL', 'Example Co', -2000, '2026-12-01', 0, 'Income', null, 0, 0],
  [2, 2, 'CORNER MKT 1', 'Corner Market', 40, '2026-12-02', 0, 'Groceries', 'Food', 0, 0],
  [3, 2, 'CORNER MKT 2', 'Corner Market', 35.5, '2026-12-20', 1, 'Food', null, 0, 0],
  [4, 2, 'SHOE RETURN', 'Shoe Shop', -60, '2026-12-05', 0, 'Shopping', null, 0, 1],
  [5, 1, 'CARD PAYMENT', null, 300, '2026-12-10', 0, 'Transfer', null, 1, 0],
  [6, 2, 'CARD PAYMENT', null, -300, '2026-12-10', 0, 'Transfer', null, 1, 0],
  [7, 2, 'SHOE SHOP', 'Shoe Shop', 100, '2026-11-28', 0, 'Shopping', null, 0, 0],
  [8, 2, "O'BRIEN 50%_OFF", null, 20, '2026-11-03', 0, null, null, 0, 0],
  [9, 2, 'CORNER MKT 1', 'Corner Market', 25, '2026-11-30', 0, 'Food', null, 0, 0],
  [10, 2, 'CAFÉ NOIR', 'CAFÉ NOIR', 4.5, '2025-12-31', 0, 'Food', null, 0, 0],
].forEach((r) => insert.run(...r));
const run = ({ sql, params }) => db.prepare(sql).all(...params).map((r) => ({ ...r }));

const TODAY = '2026-12-21';
const f = (over) => ({ ...F.NO_FILTERS, ...over });
const ids = (over) => run(F.pageQuery(f(over), TODAY, 50, 0)).map((r) => r.id);

// ── Filters → SQL ─────────────────────────────────────────────────────
eq('no filters: all, newest first', ids({}), [3, 6, 5, 4, 2, 1, 9, 7, 8, 10]);
eq('spending includes refunds, not transfers', ids({ type: 'spending' }), [3, 4, 2, 9, 7, 8, 10]);
eq('income excludes refunds and transfers', ids({ type: 'income' }), [1]);
eq('transfers', ids({ type: 'transfers' }), [6, 5]);
eq('refunds', ids({ type: 'refunds' }), [4]);
eq('pending', ids({ type: 'pending' }), [3]);
eq('this month', ids({ date: { kind: 'thisMonth' }, type: 'spending' }), [3, 4, 2]);
eq('last month', ids({ date: { kind: 'lastMonth' } }), [9, 7, 8]);
eq('90 days', ids({ date: { kind: '90d' } }).includes(10), false);
eq('this year', ids({ date: { kind: 'thisYear' } }).length, 9);
eq('picked month', ids({ date: { kind: 'month', month: '2025-12' } }), [10]);
eq('90 days counts today', F.dateBounds({ kind: '90d' }, '2026-03-31'), { since: '2026-01-01' });
eq('accounts are OR', [ids({ accountIds: [1] }), ids({ accountIds: [1, 2] }).length], [[5, 1], 10]);
eq('category uses the custom name', ids({ categories: ['Food'] }), [3, 2, 9, 10]);
eq('uncategorized', ids({ categories: ['Uncategorized', 'Shopping'] }), [4, 7, 8]);
eq('merchant is exact', [ids({ merchant: 'Corner Market' }), ids({ merchant: 'Corner' })], [[3, 2, 9], []]);
eq('amount bounds ignore sign and include the ends', ids({ min: 60, max: 300 }), [6, 5, 4, 7]);
eq('swapped amount bounds', ids({ min: 300, max: 60 }), [6, 5, 4, 7]);
eq('search: name or merchant, any case', [ids({ search: 'corner' }), ids({ search: ' MKT 2 ' })], [[3, 2, 9], [3]]);
eq('search: wildcards are literal', [ids({ search: '50%_' }), ids({ search: '%' }), ids({ search: '_' })], [[8], [8], [8]]);
eq('search: accents', ids({ search: 'CAFÉ' }), [10]);
eq('combined', ids({ search: 'mkt', categories: ['Food'], accountIds: [2], date: { kind: 'thisMonth' }, min: 36 }), [2]);
{
  const evil = "x'); DROP TABLE transactions; --";
  const { where, params } = F.buildWhere(
    f({ search: evil, merchant: evil, categories: [evil], accountIds: [1], min: 1 }), TODAY);
  eq('typed text never reaches the SQL', [where.includes('DROP'), params.length], [false, 6]);
  eq('hostile search is only a search', ids({ search: evil }), []);
}
eq('paging', run(F.pageQuery(f({}), TODAY, 3, 3)).map((r) => r.id), [4, 2, 1]);
{
  const r = run(F.pageQuery(f({ search: 'payroll' }), TODAY, 1, 0))[0];
  eq('row shape', [r.effective_category, r.effective_name, r.account_label], ['Income', 'Example Co', 'Everyday']);
}
{
  const s = run(F.summaryQuery(f({ date: { kind: 'thisMonth' } }), TODAY))[0];
  eq('summary nets without transfers', [s.count, F.summaryNet(s)], [6, { net: 1984.5, excluded: 2 }]);
  const t = run(F.summaryQuery(f({ type: 'transfers', accountIds: [1] }), TODAY))[0];
  eq('only transfers: their own net', F.summaryNet(t), { net: -300, excluded: 0 });
  const none = run(F.summaryQuery(f({ search: 'nothing' }), TODAY))[0];
  eq('no matches', none.count, 0);
}

// ── Chips, badge, typed amounts, day groups ───────────────────────────
{
  const all = f({
    search: 'x', merchant: 'Corner Market', date: { kind: 'month', month: '2026-10' }, type: 'refunds',
    accountIds: [1, 2], categories: ['Food'], min: 5, max: 20.5,
  });
  const chips = F.filterChips(all, (id) => `Account ${id}`);
  eq('chip labels', chips.map((c) => c.label),
    ['Corner Market', 'October 2026', 'Refunds', 'Account 1', 'Account 2', 'Food', '$5–$20.50']);
  eq('badge counts kinds', [F.activeFilterCount(all), F.activeFilterCount(F.NO_FILTERS)], [6, 0]);
  eq('removing one account', chips[3].without.accountIds, [2]);
  let left = all;
  while (F.filterChips(left, String).length) left = F.filterChips(left, String)[0].without;
  eq('removing every chip leaves the search', left, f({ search: 'x' }));
}
eq('amount labels', [F.amountLabel(5, null), F.amountLabel(null, 9), F.amountLabel(9, 5)],
  ['$5 or more', '$9 or less', '$5–$9']);
eq('typed amounts', ['12.50', '12,50', '1,250', '1.250,75', '$1,234.5', '', '.', 'abc', '20.', '.5'].map(F.parseAmount),
  [12.5, 12.5, 1250, 1250.75, 1234.5, null, null, null, 20, 0.5]);
eq('toggle', [F.toggled([1, 2], 2), F.toggled([1], 2)], [[1], [1, 2]]);
{
  const list = run(F.pageQuery(f({}), TODAY, 50, 0));
  const days = F.groupByDay(list, true);
  eq('days', days.map((d) => [d.date, d.data.length, d.net]).slice(0, 3),
    [['2026-12-20', 1, -35.5], ['2026-12-10', 2, null], ['2026-12-05', 1, 60]]);
  eq('last day unknown until the end', F.groupByDay(list, false).at(-1).net, null);
  eq('empty', F.groupByDay([], false), []);
}

// ── Aggregates ────────────────────────────────────────────────────────
{
  const q = { since: '2026-11-01', until: '2027-01-01', cutoff: 21 };
  const near = (rs) => rs.map((r) => [r.month, r.amount, r.toDay]);
  eq('monthly spending nets refunds', near(run(S.monthlyTotalsQuery(q))),
    [['2026-11', 145, 20], ['2026-12', 15.5, 15.5]]);
  eq('monthly income', near(run(S.monthlyTotalsQuery({ ...q, flow: 'income' }))), [['2026-12', 2000, 2000]]);
  eq('one category', near(run(S.monthlyTotalsQuery({ ...q, scope: { category: 'Food' } }))),
    [['2026-11', 25, 0], ['2026-12', 75.5, 75.5]]);
  eq('one merchant', near(run(S.monthlyTotalsQuery({ ...q, scope: { merchant: 'Shoe Shop' } }))),
    [['2026-11', 100, 0], ['2026-12', -60, -60]]);
  eq('month income and count', run(S.monthIncomeQuery('2026-12-01', '2027-01-01')), [{ income: 2000, cnt: 6 }]);
  eq('categories with previous month to date',
    run(S.categoryTotalsQuery({ prevSince: '2026-11-01', since: '2026-12-01', until: '2027-01-01', cutoff: 21 })),
    [{ category: 'Food', amount: 75.5, previous: 0, cnt: 2 }, { category: 'Shopping', amount: -60, previous: 0, cnt: 1 }]);
  eq('category ranking', run({ sql: S.CATEGORY_RANK_SQL, params: [] }).map((r) => r.category),
    ['Food', 'Shopping', 'Uncategorized']);
  eq('top merchants drop net refunds',
    run(S.topMerchantsQuery({ since: '2026-12-01', until: '2027-01-01', limit: 5 })),
    [{ merchant: 'Corner Market', amount: 75.5, cnt: 2, category: 'Food' }]);
  eq('top merchants in a category',
    run(S.topMerchantsQuery({ since: '2026-11-01', until: '2026-12-01', category: 'Shopping', limit: 5 })).map((r) => r.merchant),
    ['Shoe Shop']);
  eq('merchant totals',
    run(S.merchantTotalsQuery({ merchant: 'Shoe Shop', flow: 'spending', yearSince: '2025-12-21', monthSince: '2026-12-01' })),
    [{ cnt: 2, total: 40, yearCnt: 2, yearTotal: 40, monthTotal: -60, firstDate: '2026-11-28' }]);
  eq('charges skip refunds', run(S.merchantChargesQuery('Shoe Shop', 'spending', 9)), [{ date: '2026-11-28', amount: 100 }]);
  eq('budget lines', run(S.budgetLinesQuery(7, '2026-12-01', '2027-01-01')).map((r) => r.spent), [75.5, -60, null]);
  const flows = (scope) => run(S.flowCountsQuery(scope))[0];
  eq('flow: shop, employer, transfer',
    [{ merchant: 'Corner Market' }, { merchant: 'Example Co' }, { category: 'Transfer' }].map((s) => S.pickFlow(flows(s))),
    ['spending', 'income', 'transfers']);
}
eq('flow: tapped row wins if there is one', [
  S.pickFlow({ spending: 1, income: 9, transfers: 0 }, 'spending'),
  S.pickFlow({ spending: 0, income: 9, transfers: 0 }, 'spending'),
  S.pickFlow({ spending: 1, income: 9, transfers: 0 }),
], ['spending', 'income', 'income']);
eq('flow of a row', [
  S.flowOf({ amount: 5, is_transfer: false, is_refund: false }),
  S.flowOf({ amount: -5, is_transfer: false, is_refund: true }),
  S.flowOf({ amount: -5, is_transfer: false, is_refund: false }),
  S.flowOf({ amount: 5, is_transfer: true, is_refund: false }),
], ['spending', 'spending', 'income', 'transfers']);

// ── What survives a lock (src/state/viewStore.ts) ─────────────────────
{
  const V = await import('../src/state/viewStore.ts');
  const s = () => V.useViewStore.getState();
  const nav = (...keys) => ({ routes: [
    { key: 'HomeTab-1', state: { routes: [{ key: 'Home-1' }] } },
    { key: 'SpendingTab-1', state: { routes: keys.map((key) => ({ key })) } },
    { key: 'AskTab-1' }] });
  V.rememberTransactions('Transactions-a', { filters: { ...F.NO_FILTERS, type: 'income' }, searchText: '' });
  V.rememberTransactions('Transactions-b', { filters: null, searchText: 'tea' });
  eq('two screens keep their own filters', [s().transactions['Transactions-a'].filters.type, s().transactions['Transactions-b'].searchText], ['income', 'tea']);
  const kept = s().transactions;
  V.forgetClosedRoutes(nav('Spending-1', 'Transactions-a', 'Transactions-b'));
  eq('open routes: nothing changes', s().transactions === kept, true);
  V.forgetClosedRoutes(nav('Spending-1', 'Transactions-a'));
  eq('a closed route is dropped', Object.keys(s().transactions), ['Transactions-a']);
  V.setSpendingMonth('2026-08');
  V.forgetClosedRoutes(nav('Spending-1'));
  eq('the picked month stays', [s().spendingMonth, s().transactions], ['2026-08', {}]);
  V.forgetViews();
  eq('a wipe forgets it', s().spendingMonth, null);
}

// ── Breakdown and budgets ─────────────────────────────────────────────
const cat = (category, amount) => ({ category, amount, previous: 0, cnt: 1 });
{
  const many = 'abcdefghi'.split('').map((c, i) => cat(c, 100 - i));
  const b = B.breakdown([...many, cat('r', -30)]);
  eq('top and rest', [b.top.length, b.rest.length, b.refunded], [6, 3, 30]);
  eq('parts add up', b.total, [...b.top, ...b.rest].reduce((s, r) => s + r.amount, 0));
  eq('no "Other" of one', B.breakdown(many.slice(0, 7)).rest, []);
  eq('empty', B.breakdown([]), { top: [], rest: [], total: 0, refunded: 0 });
}
eq('shares', [B.shareLabel(1, 3), B.shareLabel(1, 1000), B.shareLabel(0, 0)], ['33%', '<1%', '0%']);
eq('colour follows rank', [...B.colorSlots(['c', 'a'], ['a', 'b', 'c'], 15)], [['a', 0], ['c', 2]]);
eq('colour clash moves the lower rank', [...B.colorSlots(['d', 'a', 'b'], ['a', 'b', 'c', 'd'], 3)], [['a', 0], ['b', 1], ['d', 2]]);
{
  const lines = [B.budgetLine('Fun', 0, 10), B.budgetLine('Food', 50, 45), B.budgetLine('Shop', 100, -60), B.budgetLine('Gas', 40, 44)];
  eq('risk order', lines.sort(B.byRisk).map((l) => l.category), ['Fun', 'Gas', 'Food', 'Shop']);
  eq('states', lines.map((l) => B.budgetState(l.spent, l.limit)), ['over', 'over', 'close', 'ok']);
  eq('refunds clamp to zero', lines[3].spent, 0);
  const at = (spent, limit = 100) => [B.budgetState(spent, limit), B.budgetTone(spent, limit)];
  eq('79.99 / 80 / 99.99', [79.99, 80, 99.99].map((n) => at(n)), [['ok', 'ok'], ['close', 'warning'], ['close', 'warning']]);
  eq('exactly at the limit: amber, not over', at(100), ['limit', 'warning']);
  eq('over from the first cent', at(100.01), ['over', 'expense']);
  eq('float noise is not over', at(0.1 + 0.2, 0.3), ['limit', 'warning']);
  eq('no limit, nothing spent', at(0, 0), ['ok', 'ok']);
}

// ── Recurring ─────────────────────────────────────────────────────────
const monthly = (n, amount = () => 15) =>
  Array.from({ length: n }, (_, i) => ({ date: `${M.addMonths('2026-12', -i)}-05`, amount: amount(i) }));
const every = (days, n, amount = 20) =>
  Array.from({ length: n }, (_, i) => ({ date: M.addDays('2026-12-18', -i * days), amount }));
const says = (cs, today = TODAY) => R.detectRecurring(cs, today)?.label ?? null;
eq('monthly subscription', R.detectRecurring(monthly(6), TODAY), { label: 'every month', amount: 15 });
eq('weekly and fortnightly', [says(every(7, 6)), says(every(14, 5))], ['every week', 'every two weeks']);
eq('quarterly and yearly', [says(every(91, 3)), says(every(365, 3))], ['every three months', 'every year']);
eq('small price rise still counts', says(monthly(6, (i) => (i < 2 ? 17 : 15))), 'every month');
eq('uneven amounts do not', says(monthly(6, (i) => (i === 3 ? 40 : 15))), null);
eq('a missed month does not', says(monthly(7).filter((_, i) => i !== 3)), null);
eq('too few', says(monthly(3)), null);
eq('stopped', says(monthly(6), '2027-02-20'), null);
eq('irregular shop', says([1, 4, 5, 13, 15, 26].map((d) => ({ date: `2026-11-${String(d).padStart(2, '0')}`, amount: 20 }))), null);
eq('no cadence for every 4 days', says(every(4, 10)), null);
eq('nothing', [says([]), R.typicalInterval([])], [null, null]);
eq('same-day charges are one visit', R.typicalInterval([...every(9, 4), ...every(9, 4)]), 9);
eq('interval labels', [1, 9, 91].map(R.intervalLabel), ['every day', 'about every 9 days', 'about every 3 months']);

// ── Route extras ──────────────────────────────────────────────────────
eq('extras', routeExtras(withExtras({ category: 'Food' }, { month: '2026-10', flow: 'spending' })),
  { month: '2026-10', flow: 'spending' });
eq('bad or missing extras', [routeExtras(undefined), routeExtras({ month: 'soon', flow: 'x' })],
  [{ month: null, flow: null }, { month: null, flow: null }]);

console.log(`${passes} passed, ${failures} failed`);
if (failures) process.exit(1);
console.log('ALL PASS');
