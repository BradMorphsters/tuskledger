/**
 * Pure-function unit test for the privacy rules (src/privacy/policy.ts).
 * Plain Node, no jest — run from mobile/:
 *   node scripts/test-privacy.mjs
 * (Node < 22.18: node --experimental-strip-types scripts/test-privacy.mjs)
 *
 * All figures are fictional.
 */
import {
  GRACE_OPTIONS, INITIAL_PROMPT, authErrorMessage, maskIfHidden, maskMoney, parseGraceMs,
  promptBackgrounded, promptFinished, promptStarted, shouldAutoPrompt, shouldLockOnForeground,
  speakMasked,
} from '../src/privacy/policy.ts';

let failures = 0;
function eq(label, got, want) {
  const ok = Object.is(got, want);
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}: got ${got}, want ${want}`);
}

// ---- lock on foreground
const MIN = 60_000;
const T = 1_000_000_000;
const lock = (o) => shouldLockOnForeground({ lockEnabled: true, backgroundedAtMs: T, nowMs: T, graceMs: MIN, ...o });
eq('disabled, cold start', lock({ lockEnabled: false, backgroundedAtMs: null }), false);
eq('disabled, long away', lock({ lockEnabled: false, nowMs: T + 99 * MIN }), false);
eq('cold start', lock({ backgroundedAtMs: null }), true);
eq('cold start ignores grace', lock({ backgroundedAtMs: null, graceMs: 15 * MIN }), true);
eq('within grace', lock({ nowMs: T + MIN - 1 }), false);
eq('exactly at grace', lock({ nowMs: T + MIN }), false);
eq('past grace', lock({ nowMs: T + MIN + 1 }), true);
eq('immediate, 0 ms away', lock({ graceMs: 0 }), true);
eq('clock went backwards', lock({ nowMs: T - 1 }), true);
eq('NaN stamp', lock({ backgroundedAtMs: NaN }), true);
eq('NaN grace', lock({ graceMs: NaN }), true);

// ---- grace options
eq('grace values', GRACE_OPTIONS.map((o) => o.ms / MIN).join(), '0,1,5,15');
eq('parse stored grace', parseGraceMs('300000'), 300000);
for (const bad of [null, undefined, '', 'abc', '-1', '7', '99999999']) eq(`parse bad grace ${bad}`, parseGraceMs(bad), 0);

// ---- prompting
let p = INITIAL_PROMPT;
eq('prompts on arrival', shouldAutoPrompt(p, true), true);
eq('waits until active', shouldAutoPrompt(p, false), false);
p = promptStarted(p);
eq('not while sheet is up', shouldAutoPrompt(p, true), false);
p = promptFinished(p, 'user_cancel');
eq('no loop after cancel (sheet flicker)', shouldAutoPrompt(p, true), false);
p = promptBackgrounded(p);
eq('real return prompts again', shouldAutoPrompt(p, true), true);
p = promptFinished(promptStarted(p), 'system_cancel');
eq('interrupted without leaving: no re-prompt', shouldAutoPrompt(p, true), false);
p = promptFinished(promptBackgrounded(promptStarted(p)), 'system_cancel');
eq('left mid-prompt: ask once more', shouldAutoPrompt(p, true), true);
p = promptFinished(promptBackgrounded(promptStarted(p)), 'system_cancel');
eq('but only once', shouldAutoPrompt(p, true), false);
p = promptBackgrounded(p);
eq('a later real return resets the cap', shouldAutoPrompt(p, true) && p.retries === 0, true);
p = promptFinished(promptBackgrounded(promptStarted(INITIAL_PROMPT)), 'user_cancel');
eq('user cancel is final even if backgrounded', shouldAutoPrompt(p, true), false);
for (const e of ['user_cancel', 'lockout', 'passcode_not_set', 'unavailable', 'unknown: -1, x', undefined]) {
  eq(`message for ${e}`, authErrorMessage(e).length > 10, true);
}

// ---- masking: exact output
const cases = [
  ['$1,234.56', '$••••'],
  ['$0.00', '$••••'],
  ['$9', '$••••'],
  ['$98,765,432.10', '$••••'],
  ['-$1,234.56', '−$••••'],
  ['−$1,234', '−$••••'],
  ['+$1,234', '+$••••'],
  ['$-45', '−$••••'],
  ['($45.00)', '($••••)'],
  ['$1.2k', '$••••'],
  ['$3.4M', '$••••'],
  ['$3.4 million', '$••••'],
  ['$1e+21', '$••••'],
  ['$.50', '$••••'],
  ['$20–45', '$••••'],
  ['$20-$45', '$••••'],
  ['$12/mo', '$••••/mo'],
  ['12.5%', '••%'],
  ['-3%', '−••%'],
  ['+0.4 %', '+••%'],
  ['5-10%', '••%'],
  ['12 percent', '••%'],
  ['1,234.56', '••••'],
  ['-42', '−••••'],
  ['USD 1,234', 'USD ••••'],
  ['1.234,56 €', '•••• €'],
  ['1 234,56 €', '•••• €'],
  ['1\u202f234,56\u00a0€', '••••\u00a0€'],
  ["CHF 1'234.50", 'CHF ••••'],
  ['$١٬٢٣٤٫٥٦', '$••••'],
  ['45 dollars', '•••• dollars'],
  ['—', '—'],
  ['', ''],
  ['Groceries', 'Groceries'],
  ['Jun 9', 'Jun 9'],
  ['5 transactions in 2025', '5 transactions in 2025'],
  ["You've spent $1,234.56 this month across 12 transactions.", "You've spent $•••• this month across 12 transactions."],
  ['$45.00 at Example Market (Jun 9), 12% of the total', '$•••• at Example Market (Jun 9), ••% of the total'],
  ['In 2025 $45 went to fees', 'In 2025 $•••• went to fees'],
  ['$5 before lunch, $6 million later', '$•••• before lunch, $•••• later'],
  ['Net: +$10 / -$20', 'Net: +$•••• / −$••••'],
];
for (const [input, want] of cases) {
  eq(`mask ${JSON.stringify(input)}`, maskMoney(input), want);
  eq('  idempotent', maskMoney(want), want);
}

// ---- masking: no magnitude leak, across the formats theme.ts produces
const outputs = new Set();
for (let e = 0; e < 12; e++) {
  const s = (10 ** e * 1.37).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  outputs.add(maskMoney('$' + s));
}
eq('every magnitude masks identically', [...outputs].join('|'), '$••••');
let leaked = 0;
for (const loc of ['en-US', 'de-DE', 'fr-FR', 'de-CH', 'en-IN', 'ar-EG', 'fa-IR', 'hi-IN-u-nu-deva', 'sv-SE']) {
  for (const n of [0, 7, 1234.5, 9876543.21]) {
    const s = n.toLocaleString(loc, { minimumFractionDigits: 2 });
    for (const t of ['$' + s, '-$' + s, s, s + '%']) {
      if (/[0-9\u0660-\u0669\u06F0-\u06F9\u0966-\u096F]/.test(maskMoney(t))) { leaked++; console.log('LEAK', loc, t, maskMoney(t)); }
    }
  }
}
eq('no digit survives in any locale', leaked, 0);

// ---- the spoken version
for (const [input, want] of [
  ['-$1,234.56', 'Amount hidden'],
  ['Visa, $20.00, due today', 'Visa, Amount hidden, due today'],
  ['+$1,234 (+5.2%)', 'Amount hidden (Percentage hidden)'],
  ['up 5.2 percent', 'up Percentage hidden'],
  ['12,34 €', 'Amount hidden'],
  ['Checking ••••1234', 'Checking ••••1234'],
  ['5 transactions', '5 transactions'],
]) eq(`say ${JSON.stringify(input)}`, speakMasked(input), want);

eq('maskIfHidden off', maskIfHidden('$12.00', false), '$12.00');
eq('maskIfHidden on', maskIfHidden('$12.00', true), '$••••');

// ---- the widget's snapshot (src/widget/snapshot.ts), its surroundings replaced
{
  const { registerHooks } = await import('node:module');
  const t = (globalThis.__widgetTest = { hide: false, written: [], reads: 0, during: () => {} });
  const stub = {
    '../db/queries': `const t = globalThis.__widgetTest;
      export const listAccounts = async () => { t.reads++; t.during(); return [{ id: 1, name: 'Checking', type: 'depository', current_balance: 512 }]; };
      export const currentMonthSummary = async () => ({ income: 5, spending: 3, net: 2, transactionCount: 4 });
      export const netWorth = async () => ({ net: 900 });
      export const upcomingBills = async () => [['Late', -1, 10], ['Nothing owed', 0, 0], ['Visa', 3, 20], ['Loan', 5, 30]]
        .map(([account_name, days_until, amount], i) => ({ id: String(i), account_name, days_until, amount, due_date: '2026-09-1' + i }));`,
    '../docs/store': `export const hydrateDocs = async () => {}; export const useDocsStore = { getState: () => ({ docs: {} }) };`,
    '../insights/store': 'export const useInsightsStore = { getState: () => ({ insights: null }) };',
    '../privacy/store': `export const hydratePrivacy = async () => {};
      export const usePrivacyStore = { getState: () => ({ hideAmounts: globalThis.__widgetTest.hide }) };`,
    '../../modules/widget-bridge/src/index': `export const writeSnapshot = async (s) => { globalThis.__widgetTest.written.push(JSON.parse(s)); };
      export const reloadAll = async () => {};`,
  };
  registerHooks({
    resolve: (spec, ctx, next) => (ctx.parentURL?.endsWith('/widget/snapshot.ts') && stub[spec]
      ? { url: `data:text/javascript,${encodeURIComponent(stub[spec])}`, shortCircuit: true }
      : next(/^\.\.?\//.test(spec) && !/\.\w+$/.test(spec) ? `${spec}.ts` : spec, ctx)),
  });
  globalThis.__DEV__ = true;
  const { publishSnapshot } = await import('../src/widget/snapshot.ts');
  const fields = () => Object.keys(t.written.at(-1)).sort().join();
  await publishSnapshot();
  eq('widget: figures when shown', t.written.at(-1).totalCash, 512);
  eq('widget: net worth', t.written.at(-1).netWorth, 900);
  eq('widget: next bill still to pay', JSON.stringify(t.written.at(-1).nextBill), '{"name":"Visa","dueDate":"2026-09-12","amount":20}');
  t.hide = true;
  await publishSnapshot();
  eq('widget: nothing but a flag when hidden', fields(), 'amountsHidden,updatedAt');
  eq('widget: figures not even read', t.reads, 1);
  t.hide = false;
  t.during = () => { t.hide = true; };
  await publishSnapshot();
  eq('widget: hidden while reading', fields(), 'amountsHidden,updatedAt');
}

if (failures) {
  console.log(`${failures} FAILURE(S)`);
  process.exit(1);
}
console.log('ALL PASS');
