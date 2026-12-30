/**
 * Pure-function unit test for buildAlerts() / dedupeAlerts()
 * (src/alerts/rules.ts). Plain Node — run from mobile/:
 *   node scripts/test-alerts.mjs
 *
 * Fictional data throughout.
 */
import { registerHooks } from 'node:module';

// The app's imports have no file extension; Metro adds it, Node doesn't.
registerHooks({
  resolve: (spec, ctx, next) =>
    next(/^\.\.?\//.test(spec) && !/\.\w+$/.test(spec) ? `${spec}.ts` : spec, ctx),
});
const { buildAlerts, dedupeAlerts, orderAlerts } = await import('../src/alerts/rules.ts');
const { billPayment } = await import('../src/docs/logic.ts');

let failures = 0;
function eq(label, got, want) {
  const ok = Object.is(got, want);
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
}

const base = {
  today: '2026-09-06', // a Sunday
  weekday: 0,
  bills: [
    { id: '1:mortgage', account_name: 'Home Loan', kind: 'mortgage', due_date: '2026-09-07', days_until: 1, amount: 1500 },
    { id: '2:credit_card', account_name: 'Visa', kind: 'credit_card', due_date: '2026-09-06', days_until: 0, amount: 200 },
    { id: '3:credit_card', account_name: 'Store Card', kind: 'credit_card', due_date: '2026-09-04', days_until: -2, amount: null },
    { id: '4:mortgage', account_name: 'Far Off', kind: 'mortgage', due_date: '2026-09-20', days_until: 14, amount: 900 },
  ],
  budget: {
    month: 9, year: 2026,
    rows: [
      { category: 'Groceries', limit_amount: 500, spent: 420 },   // 84% → tier 80
      { category: 'Dining', limit_amount: 200, spent: 250 },      // 125% → tier 100
      { category: 'Fuel', limit_amount: 150, spent: 60 },         // 40% → nothing
      { category: 'Zero', limit_amount: 0, spent: 10 },           // guard: no divide by zero
    ],
  },
  largeTransactions: [
    { merchant: 'Hardware Barn', date: '2026-09-03', amount: 640, typical_amount: 45 },
  ],
  priceHikes: [
    { merchant: 'StreamBox', latest_amount: 19, typical_amount: 15, delta_pct: 26.7 },
  ],
  digestWeekEnd: '2026-09-06',
  pace: null,
};

const alerts = buildAlerts(base, false);
const kinds = alerts.map((a) => a.kind);
eq('bill alerts (tomorrow, today, overdue; not the 14-day one)', kinds.filter((k) => k === 'bill-due').length, 3);
const owing = (amount) => buildAlerts({ ...base, bills: [{ ...base.bills[1], amount }] }, false)
  .filter((a) => a.kind === 'bill-due').length;
eq('no bill alert when nothing is owed (0, credit), one when unknown', [0, -20, null, 5].map(owing).join(), '0,0,1,1');
eq('budget tier alerts (80 + 100, not 40%, not zero-limit)', kinds.filter((k) => k === 'budget-tier').length, 2);
eq('large charge alert', kinds.filter((k) => k === 'large-charge').length, 1);
eq('price hike alert', kinds.filter((k) => k === 'price-hike').length, 1);
eq('digest ready on Sunday', kinds.filter((k) => k === 'digest-ready').length, 1);

const overdue = alerts.find((a) => a.key.startsWith('bill:3:'));
eq('past due: not called unpaid', overdue.title, 'Card payment due date passed');
eq('past due body without amount', overdue.body, 'Store Card · check it was paid');
const tomorrow = alerts.find((a) => a.key.startsWith('bill:1:'));
eq('tomorrow title', tomorrow.title, 'Mortgage due tomorrow');
eq('tomorrow body', tomorrow.body, 'Home Loan · $1,500');

const dining = alerts.find((a) => a.key === 'budget:2026-9:Dining:100');
eq('over: title', dining.title, 'Dining is over budget');
eq('100% tier body', dining.body, '$250 of $200 — $50 over.');
const groceries = alerts.find((a) => a.key === 'budget:2026-9:Groceries:80');
eq('80% tier title', groceries.title, 'Groceries at 84% of budget');
{
  const at = (spent, hide = false) => buildAlerts({
    ...base, bills: [], largeTransactions: [], priceHikes: [], digestWeekEnd: null,
    budget: { ...base.budget, rows: [{ category: 'Pets', limit_amount: 100, spent }] },
  }, hide)[0];
  eq('exactly spent: same key, not called over', [at(100).key, at(100).title].join(), 'budget:2026-9:Pets:100,Pets budget spent');
  eq('exactly spent: body', at(100).body, 'All $100 used, nothing left this month.');
  eq('exactly spent, hidden', at(100, true).body, 'Nothing is left for this month. See Budgets on Home.');
  eq('nearly all is not 100%', at(99.7).title, 'Pets at 99% of budget');
  eq('80% exactly', at(80).title, 'Pets at 80% of budget');
}

// ---- Hide amounts
{
  const input = {
    ...base,
    bills: [...base.bills, { ...base.bills[2], id: '5:credit_card', amount: 75, payment: { due_date: '2026-09-04', status: 'partial', basis: null, paid_amount: 20, paid_on: null } }],
    budget: { ...base.budget, rows: [...base.budget.rows, { category: 'Pets', limit_amount: 100, spent: 100 }] },
  };
  const shown = buildAlerts(input, false);
  const hidden = buildAlerts(input, true);
  const all = ['bill-due', 'budget-tier', 'digest-ready', 'large-charge', 'price-hike'];
  eq('every kind is covered', [...new Set(hidden.map((a) => a.kind))].sort().join(), all.join());
  eq('same alerts and keys either way', JSON.stringify(hidden.map((a) => a.key)), JSON.stringify(shown.map((a) => a.key)));
  // The names here hold no digits, so any digit would be a figure.
  for (const a of hidden) eq(`no figures: ${a.title} / ${a.body}`, /[\d$%•]/.test(a.title + a.body), false);
  eq('the check itself works', shown.filter((a) => /[\d$%]/.test(a.title + a.body)).length, 8);
  eq('hidden bill still says which', hidden[0].title + ' / ' + hidden[0].body, 'Mortgage due tomorrow / Home Loan');
  const seen = dedupeAlerts(shown, {}, input.today);
  eq('turning it on re-announces nothing', dedupeAlerts(hidden, seen.fired, input.today).fresh.length, 0);
}

// ---- payments the laptop has seen
{
  const doc = (status, due_date) => ({ bills: { '2:credit_card': { due_date, status, basis: null, paid_amount: null, paid_on: null } } });
  const count = (d) => buildAlerts({ ...base, bills: [{ ...base.bills[1], payment: billPayment(d, base.bills[1]) }] }, false)
    .filter((a) => a.kind === 'bill-due').length;
  const statuses = ['paid', 'minimum_met', 'partial', 'not_seen', 'unknown'];
  eq('settled bills are not announced', statuses.map((s) => count(doc(s, '2026-09-06'))).join(), '0,0,1,1,1');
  eq('paid last month says nothing about this one', count(doc('paid', '2026-08-06')), 1);
  eq('no document: as before', count(null), 1);
}

// Not Sunday → no digest alert
const weekdayAlerts = buildAlerts({ ...base, weekday: 3 }, false);
eq('no digest on Wednesday', weekdayAlerts.some((a) => a.kind === 'digest-ready'), false);

// No digest cached → no digest alert even on Sunday
eq('no digest without cache', buildAlerts({ ...base, digestWeekEnd: null }, false).some((a) => a.kind === 'digest-ready'), false);

// Dedupe: first pass fires all; second pass fires none; keys recorded with today
let d = dedupeAlerts(alerts, {}, base.today);
eq('first pass fresh count', d.fresh.length, alerts.length);
eq('fired ledger size', Object.keys(d.fired).length, alerts.length);
let d2 = dedupeAlerts(alerts, d.fired, base.today);
eq('second pass fresh count', d2.fresh.length, 0);

// A bill moving from "tomorrow" to "today" is a new key → fires again
const nextDay = buildAlerts({
  ...base,
  today: '2026-09-07', weekday: 1,
  bills: [{ id: '1:mortgage', account_name: 'Home Loan', kind: 'mortgage', due_date: '2026-09-07', days_until: 0, amount: 1500 }],
  budget: null, largeTransactions: [], priceHikes: [],
}, false);
const d3 = dedupeAlerts(nextDay, d2.fired, '2026-09-07');
eq('due-today fires after due-tomorrow', d3.fresh.length, 1);
eq('due-today title', d3.fresh[0].title, 'Mortgage due today');

// Pruning: a key fired 60 days ago drops out of the ledger
const old = { 'bill:old:2026-07-01:0': '2026-07-01', ...d3.fired };
const d4 = dedupeAlerts([], old, '2026-09-07');
eq('old key pruned', 'bill:old:2026-07-01:0' in d4.fired, false);
eq('recent keys kept', Object.keys(d4.fired).length, Object.keys(d3.fired).length);

// Spending pace: Home's rule, once a month, no figures when hidden
{
  const pace = { delta: 412.4, pct: 22.6, today: 12, baselineWindow: 4 };
  const run = (p, hide = false, today = '2026-09-12') =>
    buildAlerts({ ...base, today, pace: p && { ...pace, ...p } }, hide).filter((a) => a.kind === 'pace');
  eq('pace: both thresholds and the day', [{}, { pct: 14.9 }, { delta: 199 }, { today: 6 }, { pct: null }, null].map((p) => run(p).length).join(), '1,0,0,0,0,0');
  eq('pace: figures', run({})[0].body, '$412 (23%) over your 4-month average for this day.');
  eq('pace: hidden', /\d/.test(run({}, true)[0].title + run({}, true)[0].body), false);
  eq('pace: one key a month', [run({})[0].key, run({}, false, '2026-10-12')[0].key].join(), 'pace:2026-09,pace:2026-10');
}

// ---- the scheduler, with everything around it replaced by stand-ins
{
  const t = (globalThis.__alertTest = { meta: { alerts_enabled: 'on' }, sent: [], docs: () => Promise.resolve() });
  const stub = {
    '../db/sqlite': `const t = globalThis.__alertTest;
      export const getMeta = async (k) => t.meta[k] ?? null; export const setMeta = async (k, v) => { t.meta[k] = v; };`,
    '../docs/store': `export const refreshDocs = () => globalThis.__alertTest.docs(); export const hydrateDocs = async () => {};
      export const useDocsStore = { getState: () => ({ docs: {} }) };`,
    '../db/queries': `export const budgetProgress = async () => null; export const spendingPace = async () => null; export const upcomingBills = async () => [
      { id: '1:credit_card', account_name: 'Visa', kind: 'credit_card', due_date: '2026-09-06', days_until: 0, amount: 5 }];`,
    '../insights/store': 'export const useInsightsStore = { getState: () => ({ insights: null }) };',
    '../privacy/store': `const t = globalThis.__alertTest; export const hydratePrivacy = async () => { t.ready = true; };
      export const usePrivacyStore = { getState: () => ({ hideAmounts: t.ready ? !!t.hide : true }) };`,
    './notify': `export const presentNow = async (title, body, data) => {
      const t = globalThis.__alertTest; t.sent.push(title); t.last = { title, body, data }; return true; };`,
    '../trading/store': `const t = globalThis.__alertTest; export const refreshTrading = async () => { t.asked = (t.asked ?? 0) + 1; };
      export const useTradingStore = { getState: () => ({}) }; export const waitingNow = () => t.orders ?? [];`,
  };
  registerHooks({
    resolve: (spec, ctx, next) => (ctx.parentURL?.endsWith('/scheduler.ts') && stub[spec]
      ? { url: `data:text/javascript,${encodeURIComponent(stub[spec])}`, shortCircuit: true }
      : next(spec, ctx)),
  });
  globalThis.__DEV__ = true;
  const { runAlertsAfterSync } = await import('../src/alerts/scheduler.ts');
  // Two syncs that end up waiting for the same documents.
  let arrive;
  const shared = new Promise((r) => { arrive = r; });
  t.docs = () => shared;
  const both = Promise.all([runAlertsAfterSync(), runAlertsAfterSync()]);
  arrive();
  await both;
  eq('overlapping syncs announce a bill once', t.sent.join(), 'Card payment due today');
  eq('amounts shown when not hidden', t.last.body, 'Visa · $5');
  // Hidden: same ledger, no figure anywhere in what iOS is given.
  t.hide = true;
  await runAlertsAfterSync();
  eq('hiding amounts re-announces nothing', t.sent.length, 1);
  delete t.meta.alerts_fired_v1;
  await runAlertsAfterSync();
  eq('hidden notification', JSON.stringify(t.last), '{"title":"Card payment due today","body":"Visa","data":{"kind":"bill-due"}}');
  // Documents that never come.
  t.sent.length = 0;
  delete t.meta.alerts_fired_v1;
  t.docs = () => new Promise(() => {});
  const realTimeout = globalThis.setTimeout;
  const waits = [];
  globalThis.setTimeout = (fn, ms) => { waits.push(ms); return realTimeout(fn, 0); };
  await runAlertsAfterSync();
  globalThis.setTimeout = realTimeout;
  eq('a fetch that hangs delays alerts, but only so long', [t.sent.length, waits[0] <= 15000].join(), '1,true');
}

// ---- the trading bot's orders
{
  const orders = [{ id: 'o1', terms: 'Buy 10 shares of ZZZQ, at most $2.50 each' }];
  eq('order: says what it is', orderAlerts(orders, false)[0].body, orders[0].terms);
  const hidden = orderAlerts(orders, true)[0];
  eq('order, hidden: neither the stock nor a figure', /ZZZQ|\d/.test(hidden.title + hidden.body), false);

  const t = globalThis.__alertTest;
  const { runAlertsAfterSync } = await import('../src/alerts/scheduler.ts');
  Object.assign(t, { meta: {}, orders, hide: false, docs: () => new Promise(() => {}) });
  t.sent.length = 0;
  await runAlertsAfterSync();
  eq('order: nothing while its switch is off, and the laptop is not asked', [t.sent.length, t.asked ?? 0].join(), '0,0');
  t.meta.order_alerts_enabled = 'on';
  await runAlertsAfterSync();
  await runAlertsAfterSync();
  eq('order: with only its own switch on, announced once, without waiting for documents', t.sent.join(), 'An order needs your approval');
  eq('order: what a tap opens', t.last.data.kind, 'order-waiting');
}

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
