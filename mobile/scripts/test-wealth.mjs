/**
 * Unit tests for src/wealth/math.ts. Plain Node, from mobile/:
 *   node scripts/test-wealth.mjs
 * All names, tickers and amounts are made up.
 */
import assert from 'node:assert/strict';
import * as m from '../src/wealth/math.ts';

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
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} vs ${b}`);

const day = (n) => new Date(Date.UTC(2026, 5, 30) - n * 86400000).toISOString().slice(0, 10);
/** Daily history ending `day(0)`, net worth 1000 rising by 1 a day. */
const daily = (span) =>
  m.cleanHistory(
    Array.from({ length: span + 1 }, (_, i) => ({
      date: day(span - i),
      net_worth: 1000 + i,
      total_assets: 1500 + i,
      total_liabilities: 500,
    })),
  );

test('naive server times are read as UTC', () => {
  assert.equal(m.serverMs('2026-01-02T03:04:05'), Date.UTC(2026, 0, 2, 3, 4, 5));
  assert.equal(m.serverMs('2026-01-02T03:04:05.250000'), Date.UTC(2026, 0, 2, 3, 4, 5, 250));
  assert.equal(m.serverMs('2026-01-02T03:04:05+01:00'), Date.UTC(2026, 0, 2, 2, 4, 5));
  assert.equal(m.serverMs('2026-01-02T03:04:05Z'), Date.UTC(2026, 0, 2, 3, 4, 5));
  assert.equal(m.serverMs('junk'), null);
  assert.equal(m.serverMs(null), null);
});

test('stale from exactly seven days', () => {
  const now = Date.UTC(2026, 0, 20);
  assert.equal(m.staleDays('2026-01-13T00:00:01', now), null);
  assert.equal(m.staleDays('2026-01-13T00:00:00', now), 7);
  assert.equal(m.staleDays('2026-01-11T00:00:00', now), 9);
  assert.equal(m.staleDays('2026-02-11T00:00:00', now), null);
  assert.equal(m.staleDays(null, now), null);
});

test('date labels add the year only when it differs', () => {
  const now = new Date(2026, 5, 1);
  assert.equal(m.dateLabel('2026-03-04', now), 'Mar 4');
  assert.equal(m.dateLabel('2025-03-04T00:00:00', now), 'Mar 4, 2025');
  assert.equal(m.dateLabel('nope', now), 'nope');
});

test('history: sorted, junk dropped, split only where it adds up', () => {
  const h = m.cleanHistory([
    { date: '2026-01-03', net_worth: 10, total_assets: 0, total_liabilities: 0 },
    { date: '2026-01-01', net_worth: 10, total_assets: 15, total_liabilities: 5 },
    { date: '2026-01-02', net_worth: null, total_assets: 1, total_liabilities: 1 },
    { date: 'bad', net_worth: 10, total_assets: 15, total_liabilities: 5 },
    { date: '2026-01-04', net_worth: NaN, total_assets: 15, total_liabilities: 5 },
  ]);
  assert.deepEqual(h.map((p) => [p.date, p.assets, p.liabilities]), [
    ['2026-01-01', 15, 5],
    ['2026-01-03', null, null],
  ]);
});

test('live point replaces the same day and never goes back in time', () => {
  const live = { net: 9, assets: 10, liabilities: 1 };
  const h = daily(3);
  assert.equal(m.withLivePoint(h, live, day(0)).length, 4);
  assert.equal(m.withLivePoint(h, live, day(0)).at(-1).net, 9);
  assert.equal(m.withLivePoint(h, live, day(-1)).length, 5);
  const older = m.withLivePoint(h, live, day(2));
  assert.equal(older.length, 4);
  assert.equal(older.at(-1).date, day(0));
  assert.deepEqual(m.withLivePoint([], live, day(0)), []);
});

test('ranges appear only when history reaches them', () => {
  assert.deepEqual(m.availableRanges([]), []);
  assert.deepEqual(m.availableRanges(daily(0)), []);
  assert.deepEqual(m.availableRanges(daily(12)), ['All']);
  assert.deepEqual(m.availableRanges(daily(24)), ['All']);
  assert.deepEqual(m.availableRanges(daily(30)), ['1M']);
  assert.deepEqual(m.availableRanges(daily(60)), ['1M', 'All']);
  assert.deepEqual(m.availableRanges(daily(200)), ['1M', '3M', 'All']);
  assert.deepEqual(m.availableRanges(daily(364)), ['1M', '3M', '1Y']);
  assert.deepEqual(m.availableRanges(daily(500)), ['1M', '3M', '1Y', 'All']);
});

test('period change is measured from the matching snapshot', () => {
  const h = daily(400);
  assert.equal(m.periodChange(h, '1M').delta, 30);
  assert.equal(m.periodChange(h, '1M').fromDate, day(30));
  near(m.periodChange(h, '1Y').pct, 365 / 1035);
  assert.equal(m.periodChange(h, 'All').delta, 400);
  assert.equal(m.periodChange(h, '3M', 'liabilities').delta, 0);
  assert.equal(m.periodChange(daily(12), '1M'), null);
  assert.equal(m.sliceRange(h, '1M').length, 31);
  assert.deepEqual(m.sliceRange(daily(12), '1M'), []);
});

test('a gap around the target means no answer', () => {
  const h = daily(100).filter((p) => p.date <= day(60) || p.date >= day(10));
  assert.equal(m.periodChange(h, '1M'), null);
  assert.equal(m.periodChange(h, '3M').delta, 91);
  assert.deepEqual(m.availableRanges(h), ['3M', 'All']);
});

test('no percentage from a negative or zero start, or across zero', () => {
  const two = (a, b) =>
    m.cleanHistory([
      { date: day(30), net_worth: a, total_assets: null, total_liabilities: null },
      { date: day(0), net_worth: b, total_assets: null, total_liabilities: null },
    ]);
  assert.equal(m.periodChange(two(-50, 50), '1M').pct, null);
  assert.equal(m.periodChange(two(-50, 50), '1M').delta, 100);
  assert.equal(m.periodChange(two(0, 50), '1M').pct, null);
  assert.equal(m.periodChange(two(50, -50), '1M').pct, null);
  assert.equal(m.periodChange(two(50, 0), '1M').pct, -1);
  assert.equal(m.periodChange(two(50, 60), '1M', 'assets'), null);
});

test('split toggle needs two real snapshots', () => {
  assert.equal(m.hasSplit([]), false);
  assert.equal(m.hasSplit(daily(1)), false);
  assert.equal(m.hasSplit(daily(2)), true);
});

test('percent text', () => {
  assert.equal(m.percent(0.0423), '4.2%');
  assert.equal(m.percent(0.0996), '10%');
  assert.equal(m.percent(0.381), '38%');
  assert.equal(m.percent(-0.05), '−5.0%');
  assert.equal(m.percent(-0.00001), '0.0%');
  assert.equal(m.percent(null), '—');
  assert.equal(m.percent(NaN), '—');
  assert.equal(m.percent(Infinity), '—');
  assert.equal(m.signedPercent(0.05), '+5.0%');
  assert.equal(m.signedPercent(-0.05), '−5.0%');
  assert.equal(m.signedPercent(0.00001), '0.0%');
  assert.equal(m.signedPercent(0), '0.0%');
});

test('leverage', () => {
  const l = m.leverage(300, 100);
  near(l.assetPart, 0.75);
  near(l.debtPart, 0.25);
  near(l.debtToAssets, 1 / 3);
  assert.equal(m.leverage(0, 0), null);
  assert.equal(m.leverage(NaN, 0), null);
  assert.equal(m.leverage(0, 10).debtToAssets, null);
  assert.equal(m.leverage(10, -5).debtPart, 0);
});

const item = (id, name, current_balance) => ({
  id, name, current_balance, mask: null, type: 'x', updated_at: null,
});

test('debts: largest first, shares add to 1, zero and credit balances out', () => {
  const d = m.debts([
    { key: 'depository', label: 'Cash', side: 'asset', subtotal: 5, items: [item(1, 'Cash', 5)] },
    { key: 'credit', label: 'Credit', side: 'liability', subtotal: 95,
      items: [item(2, 'Card A', 100), item(3, 'Card B', 0), item(4, 'Card C', -5)] },
    { key: 'loan', label: 'Loans', side: 'liability', subtotal: 200, items: [item(5, 'Loan', 200)] },
    { key: 'manual-liabilities', label: 'Manual', side: 'liability', subtotal: 100,
      items: [item(2, 'IOU', 100)] },
  ]);
  assert.deepEqual(d.map((x) => x.name), ['Loan', 'Card A', 'IOU']);
  near(d.reduce((s, x) => s + x.share, 0), 1);
  assert.equal(d[2].accountId, null);
  assert.equal(new Set(d.map((x) => x.key)).size, 3);
  assert.deepEqual(m.debts([]), []);
});

test('repeated names ignore case and padding', () => {
  assert.deepEqual([...m.repeatedNames(['Checking', ' checking', 'Savings'])], ['checking']);
});

const hold = (id, account_id, ticker, value, cost_basis, extra = {}) => ({
  id, account_id, account_label: `Account ${account_id}`, ticker,
  security_name: `${ticker} Inc`, type: 'equity', quantity: value / 10, price: 10, value,
  cost_basis, gain: null, gain_pct: null, ...extra,
});
const metaFor = (h, sec, is_cash = false) => ({
  id: h.id, account_id: h.account_id, plaid_security_id: sec, is_cash,
  updated_at: null, close_price_date: null,
});
const H = [
  hold(1, 1, 'AAA', 100, 80),
  hold(2, 2, 'AAA', 300, 200),
  hold(3, 1, 'BBB', 200, null, { type: 'etf' }),
  hold(4, 1, 'CUR:USD', 50, 50, { type: 'cash' }),
  hold(5, 2, 'CCC', 90, 100),
  hold(6, 2, '—', 60, 0, { security_name: 'Some Fund', type: 'mutual fund' }),
];
const M = [
  metaFor(H[0], 'a'), metaFor(H[1], 'a'), metaFor(H[2], 'b'),
  metaFor(H[3], 'usd', true), metaFor(H[4], 'c'), metaFor(H[5], 'd'),
];
const P = m.buildPositions(H, M);
const bySym = Object.fromEntries(P.map((p) => [p.title, p]));

test('positions merge across accounts', () => {
  assert.deepEqual(P.map((p) => p.title), ['AAA', 'BBB', 'CCC', 'Some Fund', 'Cash']);
  assert.equal(bySym.AAA.value, 400);
  assert.equal(bySym.AAA.quantity, 40);
  assert.equal(bySym.AAA.id, 2);
  assert.deepEqual(bySym.AAA.lots.map((l) => l.id), [2, 1]);
  assert.equal(bySym.AAA.gain, 120);
  near(bySym.AAA.gainPct, 120 / 280);
  assert.equal(bySym['Some Fund'].subtitle, '');
});

test('no gain without a real basis, nor for cash', () => {
  assert.equal(bySym.BBB.gain, null);
  assert.equal(bySym['Some Fund'].gain, null);
  assert.equal(bySym.Cash.gain, null);
  const part = m.buildPositions(
    [hold(1, 1, 'AAA', 100, 80), hold(2, 2, 'AAA', 50, null)],
    [metaFor(H[0], 'a'), metaFor(H[1], 'a')],
  )[0];
  assert.equal(part.basis, null);
  assert.equal(part.gainPct, null);
});

test('a holding without a security row still shows', () => {
  const p = m.buildPositions([hold(9, 1, 'AAA', 1, null)], []);
  assert.equal(p.length, 1);
  assert.deepEqual(m.buildPositions([], []), []);
});

test('portfolio gain covers only holdings with a basis', () => {
  // 1050 total: 800 in positions plus a 250 balance-only account.
  const g = m.portfolioGain(P, 1050);
  assert.equal(g.gain, 490 - 380);
  near(g.pct, 110 / 380);
  near(g.coverage, 490 / 1000);
  assert.equal(m.portfolioGain([bySym.BBB, bySym.Cash], 250), null);
  assert.equal(m.portfolioGain([], 0), null);
});

test('weight and concentration', () => {
  assert.equal(m.weight(5, 0), null);
  assert.equal(m.weight(5, -1), null);
  assert.equal(m.weight(NaN, 10), null);
  near(m.concentration(P, 1000), 0.69);
  assert.equal(m.concentration(P, 0), null);
  assert.equal(m.concentration(P.slice(0, 3), 1000), null);
});

test('sorting', () => {
  const names = (k) => m.sortPositions(P, k).map((p) => p.title);
  assert.deepEqual(names('value'), ['AAA', 'BBB', 'CCC', 'Some Fund', 'Cash']);
  assert.deepEqual(names('gain'), ['AAA', 'CCC', 'BBB', 'Some Fund', 'Cash']);
  assert.deepEqual(names('name'), ['AAA', 'BBB', 'Cash', 'CCC', 'Some Fund']);
  assert.equal(P[0].title, 'AAA');
});

test('both allocations add up to the headline total', () => {
  const total = 1050;
  const cls = m.slicesByClass(P, total);
  assert.deepEqual(cls.map((s) => [s.label, s.value]), [
    ['Stocks', 490], ['ETFs', 200], ['Funds', 60], ['Cash', 50], ['Balance only', 250],
  ]);
  const acc = m.slicesByAccount(H, M, [
    { id: 1, label: 'Account 1', balance: 999 },
    { id: 3, label: 'Plan', balance: 250 },
    { id: 4, label: 'Empty', balance: 0 },
  ]);
  assert.deepEqual(acc.map((s) => [s.label, s.value]), [
    ['Account 2', 450], ['Account 1', 350], ['Plan', 250],
  ]);
  assert.equal(acc.reduce((s, x) => s + x.value, 0), total);
  assert.deepEqual(m.slicesByClass([], 0), []);
});

test('asset class labels', () => {
  assert.equal(m.assetClass('equity'), 'Stocks');
  assert.equal(m.assetClass('mutual fund', true), 'Cash');
  assert.equal(m.assetClass(null), 'Other');
  assert.equal(m.assetClass('loan'), 'Loan');
});

console.log(failures ? `\n${failures} FAILED` : '\nALL PASS');
process.exit(failures ? 1 : 0);
