/**
 * Unit test for Home's pure logic: the "Needs attention" rules
 * (src/home/attention.ts) and the hero's series (src/home/netWorth.ts).
 * Plain Node, run from mobile/:
 *   node scripts/test-attention.mjs
 *
 * Fictional data throughout.
 */
import { registerHooks } from 'node:module';

// The app's imports have no file extension; Metro adds it, Node doesn't.
registerHooks({
  resolve: (spec, ctx, next) =>
    next(/^\.\.?\//.test(spec) && !/\.\w+$/.test(spec) ? `${spec}.ts` : spec, ctx),
});
const { buildAlerts } = await import('../src/alerts/rules.ts');
const { buildAttention, daysUntil, isoDay, monthElapsed } = await import('../src/home/attention.ts');
const { billPayment } = await import('../src/docs/logic.ts');
const { maskMoney } = await import('../src/privacy/policy.ts');
const { lastDays, rangeChange, withLive } = await import('../src/home/netWorth.ts');
const wealth = await import('../src/wealth/math.ts');

let failures = 0;
function eq(label, got, want) {
  const g = JSON.stringify(got);
  const w = JSON.stringify(want);
  if (g !== w) failures++;
  console.log(`${g === w ? 'PASS' : 'FAIL'}  ${label}: got ${g}, want ${w}`);
}

const NOW = new Date(2026, 8, 15, 9, 0); // Sep 15: half of a 30-day month
const none = { bills: [], budget: null, pace: null, accounts: [], lastSyncedAt: null, charges: [] };
const run = (over, now = NOW) => buildAttention({ ...none, ...over }, now);
const ids = (items) => items.map((i) => i.id);

// ---- dates
eq('daysUntil today', daysUntil('2026-09-15', NOW), 0);
eq('daysUntil late in the evening', daysUntil('2026-09-16', new Date(2026, 8, 15, 23, 59)), 1);
eq('daysUntil across DST end', daysUntil('2026-11-02', new Date(2026, 9, 31, 12)), 2);
eq('daysUntil across a year', daysUntil('2027-01-01', new Date(2026, 11, 30)), 2);
eq('isoDay', isoDay(new Date(2026, 0, 5, 23, 59)), '2026-01-05');
eq('monthElapsed', monthElapsed(NOW), 0.5);

// ---- nothing to say
eq('no data', run({}), []);

// ---- bills
const bill = (id, due_date, amount = 200, kind = 'credit_card') => ({
  id, account_id: Number(id[0]), account_name: `Card ${id[0]}`, kind, due_date, amount,
});
const bills = [
  bill('5:credit_card', '2026-09-19'),
  bill('4:credit_card', '2026-09-18'),
  bill('3:credit_card', '2026-09-15', null),
  bill('2:mortgage', '2026-09-16', 1500, 'mortgage'),
  bill('1:credit_card', '2026-09-12'),
];
const b = run({ bills });
eq('bills: order and 3-day cutoff', ids(b), ['bill:1:credit_card', 'bill:3:credit_card', 'bill:2:mortgage', 'bill:4:credit_card']);
eq('bills: titles', b.map((i) => i.title), ['Card payment due date passed', 'Card payment due today', 'Mortgage due tomorrow', 'Card payment due in 3 days']);
eq('bills: severity', b.map((i) => i.severity), ['urgent', 'urgent', 'urgent', 'warn']);
eq('bills: kinds', b.map((i) => i.kind), ['bill-overdue', 'bill-due', 'bill-due', 'bill-due']);
eq('bills: overdue detail', b[0].detail, 'Card 1 · $200 · was due Sep 12 · check it was paid');
eq('bills: unknown amount', b[1].detail, 'Card 3');
eq('bills: target', b[0].target, { to: 'account', accountId: 1 });
eq('bills: input order is irrelevant', run({ bills: [...bills].reverse() }), b);
eq('bills: one row per bill', ids(run({ bills: [bills[4], bills[4]] })), ['bill:1:credit_card']);
eq('bills: nothing owed', run({ bills: [bill('1:c', '2026-09-15', 0), bill('2:c', '2026-09-15', -20)] }), []);
eq('bills: bad date', run({ bills: [bill('1:c', 'soon')] }), []);

// ---- bills the laptop knows about
{
  const pay = (b, status, due_date = b.due_date) => {
    const doc = { bills: { [b.id]: { due_date, status, basis: null, paid_amount: null, paid_on: null } } };
    return { ...b, payment: billPayment(doc, b) };
  };
  const late = bills[4];
  const today = bills[2];
  eq('paid: no overdue or due row', run({ bills: [pay(late, 'paid'), pay(today, 'paid')] }), []);
  eq('minimum paid: no row', run({ bills: [pay(late, 'minimum_met'), pay(today, 'minimum_met')] }), []);
  for (const s of ['not_seen', 'unknown']) {
    eq(`${s}: worded as without a document`, run({ bills: [pay(late, s), pay(today, s)] }), run({ bills: [late, today] }));
  }
  eq('no document', run({ bills: [{ ...late, payment: billPayment(null, late) }] }), run({ bills: [late] }));
  eq("last month's payment doesn't settle this month's bill",
    run({ bills: [pay(late, 'paid', '2026-08-12')] }), run({ bills: [late] }));
  const part = run({ bills: [pay(late, 'partial')] })[0];
  eq('partly paid', [part.title, part.detail], ['Card payment overdue', 'Card 1 · $200 · was due Sep 12 · partly paid']);
}

// ---- budget categories
const budget = (rows, total_limit = null, total_spent = 0) => ({
  month: 9, year: 2026, total_limit, total_spent,
  rows: rows.map(([category, spent, limit_amount]) => ({ category, spent, limit_amount })),
});
const cats = budget([['Fuel', 149, 150], ['Dining', 250, 200], ['Pets', 100, 100], ['Zero', 10, 0], ['Gifts', 125, 100]]);
const c = run({ budget: cats });
eq('categories: worst first, ties by name', ids(c), ['category:Dining', 'category:Gifts', 'category:Pets']);
eq('categories: over', [c[0].title, c[0].detail], ['Dining is over budget', '$250 of $200 · $50 over']);
eq('categories: exactly spent', [c[2].title, c[2].detail], ['Pets budget spent', '$100 of $100']);
eq('categories: target', c[0].target, { to: 'category', category: 'Dining' });
eq('categories: one row each', run({ budget: budget([['A', 2, 1], ['A', 3, 1]]) }).length, 1);
eq("categories: last month's budget", run({ budget: { ...cats, month: 8 } }), []);
eq('categories: rows not mutated', cats.rows.map((r) => r.category), ['Fuel', 'Dining', 'Pets', 'Zero', 'Gifts']);

// ---- total budget pace (half the month gone)
eq('budget pace: 10 points ahead is not enough', run({ budget: budget([], 1000, 600) }), []);
const bp = run({ budget: budget([], 1000, 610) });
eq('budget pace: 11 points ahead', bp.map((i) => [i.id, i.severity, i.title, i.detail]),
  [['budget-pace', 'warn', 'Budget is running ahead', '61% spent, 50% of the month gone']]);
eq('budget pace: too early in the month', run({ budget: budget([], 1000, 900) }, new Date(2026, 8, 6)), []);
eq('budget pace: from day 7', run({ budget: budget([], 1000, 900) }, new Date(2026, 8, 7)).length, 1);
const spent = run({ budget: budget([], 1000, 1200) }, new Date(2026, 8, 3));
eq('budget pace: over at any date', [spent[0].title, spent[0].detail], ['Over budget for the month', '$1,200 of $1,000 · $200 over']);
eq('budget pace: no total', run({ budget: budget([], null, 5000) }), []);
eq('budget pace: zero total', run({ budget: budget([], 0, 5000) }), []);
eq('budget pace: NaN', run({ budget: budget([], 1000, NaN) }), []);

// ---- spending pace
const pace = (delta, pct, today = 15) => ({ delta, pct, today, month: 9, baselineWindow: 4 });
const sp = run({ pace: pace(200, 15) });
eq('spending pace: at both thresholds', sp.map((i) => [i.id, i.detail]),
  [['spending-pace', '$200 (15%) over your 4-month average']]);
eq('spending pace: small percentage', run({ pace: pace(900, 14.9) }), []);
eq('spending pace: small amount', run({ pace: pace(199, 40) }), []);
eq('spending pace: under', run({ pace: pace(-500, -30) }), []);
eq('spending pace: no baseline', run({ pace: pace(500, null) }), []);
eq('spending pace: too early', run({ pace: pace(500, 80, 6) }, new Date(2026, 8, 6)), []);
eq('spending pace: computed on another day', run({ pace: pace(500, 80, 14) }), []);
eq('spending pace: gives way to the budget row', ids(run({ pace: pace(500, 80), budget: budget([], 1000, 700) })), ['budget-pace']);

// ---- stale accounts
const daysAgo = (n) => new Date(NOW.getTime() - n * 86_400_000).toISOString();
const acct = (id, institution, age) => ({
  id, label: `Account ${id}`, institution, updated_at: age == null ? null : daysAgo(age),
});
eq('stale: under 7 days', run({ accounts: [acct(1, 'Example Bank', 6.9), acct(2, null, null)] }), []);
const st = run({ accounts: [acct(1, 'Example Bank', 7), acct(2, 'Example Bank', 9), acct(3, 'Sample CU', 12)] });
eq('stale: grouped by institution, oldest first', st.map((i) => i.title),
  ["Sample CU isn't updating", "Example Bank isn't updating"]);
eq('stale: details', st.map((i) => i.detail),
  ['12 days old · check it on your laptop', '2 accounts, 9 days old · check it on your laptop']);
eq('stale: targets', st.map((i) => i.target), [{ to: 'account', accountId: 3 }, { to: 'wealth' }]);
const part = run({ accounts: [acct(1, 'Example Bank', 0), acct(2, 'Example Bank', 8)] });
eq('stale: one of several names the account', part[0].title, "Account 2 isn't updating");
eq('stale: no institution', run({ accounts: [acct(4, null, 8)] })[0].title, "Account 4 isn't updating");
const many = run({ accounts: [acct(1, 'A', 8), acct(2, 'B', 9), acct(3, 'C', 30), acct(4, 'C', 30)] });
eq('stale: more than two collapse', many.map((i) => [i.id, i.title, i.detail]),
  [['stale:many', "4 accounts aren't updating", 'Up to 30 days old · check them on your laptop']]);
eq('stale: the phone was away, not the bank', run({ accounts: [acct(1, 'A', 10)], lastSyncedAt: daysAgo(9.5) }), []);
eq('stale: already stale at the last sync', run({ accounts: [acct(1, 'A', 18)], lastSyncedAt: daysAgo(9) }).length, 1);
eq('stale: bad dates', run({ accounts: [{ ...acct(1, 'A', 1), updated_at: 'x' }], lastSyncedAt: 'y' }), []);

// ---- unusual charges
const charge = (o) => ({
  id: 1, merchant: 'Hardware Barn', category: 'Home', amount: 640, date: '2026-09-14',
  is_transfer: false, is_refund: false, merchantHistory: [40, 45, 50, 60], categoryHistory: [], ...o,
});
const one = (o) => run({ charges: [charge(o)] }).length;
const u = run({ charges: [charge({})] });
eq('unusual: row', u.map((i) => [i.id, i.kind, i.severity, i.title, i.detail, i.target]),
  [['charge:1', 'unusual-charge', 'info', 'Large charge at Hardware Barn', '$640 on Sep 14 · usually about $50', { to: 'transaction', id: 1 }]]);
eq('unusual: 3 days ago', one({ date: '2026-09-12' }), 1);
eq('unusual: 4 days ago', one({ date: '2026-09-11' }), 0);
eq('unusual: future date', one({ date: '2026-09-16' }), 0);
eq('unusual: transfer', one({ is_transfer: true }), 0);
eq('unusual: refund', one({ is_refund: true }), 0);
eq('unusual: money in', one({ amount: -640 }), 0);
eq('unusual: exactly 3x', one({ amount: 150 }), 1);
eq('unusual: under 3x', one({ amount: 149 }), 0);
eq('unusual: under $100', one({ amount: 99, merchantHistory: [5, 5, 5, 5] }), 0);
eq('unusual: seen this much before', one({ merchantHistory: [40, 45, 50, 640] }), 0);
eq('unusual: too little history of either kind', one({ merchantHistory: [40, 45, 50] }), 0);
const cat20 = Array(20).fill(50);
eq('unusual: new merchant, by category', run({ charges: [charge({ merchantHistory: [], categoryHistory: cat20 })] })[0].detail,
  '$640 on Sep 14 · your largest in Home in a year');
eq('unusual: category under 5x', one({ amount: 249, merchantHistory: [], categoryHistory: cat20 }), 0);
eq('unusual: category needs 20 charges', one({ merchantHistory: [], categoryHistory: cat20.slice(1) }), 0);
eq('unusual: uncategorized says nothing', one({ category: 'Uncategorized', merchantHistory: [], categoryHistory: cat20 }), 0);
eq('unusual: known merchant ignores the category', one({ merchantHistory: [600, 600, 600, 600], categoryHistory: cat20 }), 0);
eq('unusual: pending and posted copy', ids(run({ charges: [charge({ id: 1 }), charge({ id: 2 })] })), ['charge:2']);

// ---- everything at once, in priority order
const all = run({
  bills, budget: budget([['Dining', 250, 200]], 1000, 700),
  accounts: [acct(1, 'A', 8)], charges: [charge({})],
});
eq('all: kinds in order', all.map((i) => i.kind),
  ['bill-overdue', 'bill-due', 'bill-due', 'bill-due', 'category-over', 'budget-pace', 'stale-account', 'unusual-charge']);
const rank = { urgent: 0, warn: 1, info: 2 };
eq('all: severity never rises down the list', all.every((x, i) => i === 0 || rank[all[i - 1].severity] <= rank[x.severity]), true);
eq('all: unique ids', new Set(ids(all)).size, all.length);
eq('all: no money in titles', all.some((i) => /[$%]/.test(i.title)), false);
eq('all: nothing survives the mask', [...all, ...sp].filter((i) => /\$\d|\d%/.test(maskMoney(i.detail))).map((i) => i.detail), []);

// ---- laptop timestamps are UTC without a zone
{
  const at = new Date('2026-09-15T12:00:00Z');
  const stale = (updated_at) => run({ accounts: [{ id: 1, label: 'A', institution: null, updated_at }] }, at).length;
  eq('stale: naive UTC reads like Z', ['2026-09-08T12:00:00', '2026-09-08T12:00:00Z', '2026-09-08T12:30:00'].map(stale), [1, 1, 0]);
}

// ---- agreement with the notifications
const alerts = buildAlerts({
  today: '2026-09-15', weekday: 2, largeTransactions: [], priceHikes: [], digestWeekEnd: null,
  bills: bills.map((x) => ({ ...x, days_until: daysUntil(x.due_date, NOW) })),
  budget: cats,
}, false);
const strip = run({ bills, budget: cats });
eq('notified bills have a row with the same title',
  alerts.filter((a) => a.kind === 'bill-due').map((a) => a.title).filter((t) => !strip.some((i) => i.title === t)), []);
eq('notified 100% categories are the listed ones, titled the same',
  alerts.filter((a) => a.key.endsWith(':100')).map((a) => a.title).sort(),
  strip.filter((i) => i.kind === 'category-over').map((i) => i.title).sort());

// ---- net-worth series
const pts = (...rows) => rows.map(([date, net_worth]) => ({ date, net_worth }));
const live = withLive(pts(['2026-08-10', 100], ['2026-09-01', NaN], ['2026-09-10', 110], ['2026-09-15', 111]), 120, '2026-09-15');
eq('withLive: ends in the live figure', live, pts(['2026-08-10', 100], ['2026-09-10', 110], ['2026-09-15', 120]));
eq('withLive: no figure', withLive([], NaN, '2026-09-15'), []);
eq('lastDays', lastDays(live, 30).map((p) => p.date), ['2026-09-10', '2026-09-15']);
eq('lastDays: empty', lastDays([], 30), []);
eq('rangeChange: covers the range', rangeChange(live, 36), { amount: 20, since: null });
eq('rangeChange: history starts late', rangeChange(live, 90), { amount: 20, since: '2026-08-10' });
eq('withLive: a late snapshot moves the end', withLive(pts(['2026-09-16', 5]), 7, '2026-09-15'), pts(['2026-09-16', 7]));
{
  // Every other day, so no range starts on an exact match.
  const rows = Array.from({ length: 200 }, (_, i) => [
    new Date(Date.UTC(2026, 8, 14 - i * 2)).toISOString().slice(0, 10), 1000 - i * i,
  ]).reverse();
  const home = withLive(pts(...rows), 1200, '2026-09-15');
  const tab = home.map((p) => ({ date: p.date, net: p.net_worth, assets: null, liabilities: null }));
  for (const [key, days] of [['1M', 30], ['3M', 91], ['1Y', 365]]) {
    eq(`Home and Wealth agree on ${key}`, rangeChange(lastDays(home, days), days).amount, wealth.periodChange(tab, key).delta);
  }
}
eq('rangeChange: one point', rangeChange(live.slice(-1), 30), null);

// ── The trading bot's orders ──
const order = { id: 'o1', terms: 'Buy 10 shares of ZZZQ, at most $2.50 each' };
const withOrder = run({ bills, orders: [order] });
eq('an order comes before everything else', [withOrder[0].kind, withOrder[0].severity, withOrder[0].detail], ['order-waiting', 'urgent', order.terms]);
eq('several orders are one row', run({ orders: [order, { ...order, id: 'o2' }] }).filter((x) => x.kind === 'order-waiting').map((x) => x.title), ['2 orders need your approval']);
eq('no orders, no row', run({ orders: [] }).some((x) => x.kind === 'order-waiting'), false);

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
