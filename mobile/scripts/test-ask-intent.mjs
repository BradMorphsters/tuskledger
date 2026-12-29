/**
 * Pure-function unit test for parseLocalIntent() / resolvePeriod()
 * (src/ask/intent.ts). Plain Node — run from mobile/:
 *   node scripts/test-ask-intent.mjs
 *
 * The corpus mirrors backend/tests/test_ask_common_questions.py so the phone's
 * offline parser and the laptop's router agree on what everyday phrasings mean.
 */
import { parseLocalIntent, resolvePeriod } from '../src/ask/intent.ts';

let failures = 0;
function eq(label, got, want) {
  const g = JSON.stringify(got), w = JSON.stringify(want);
  const ok = g === w;
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}: got ${g}, want ${w}`);
}
function kind(q, want) {
  const r = parseLocalIntent(q, now);
  eq(`route "${q}"`, r ? r.kind : null, want);
  return r;
}

// Fixed "now": Tue 15 Sep 2026 (local).
const now = new Date(2026, 8, 15, 12, 0, 0);

// ── periods ──────────────────────────────────────────────────────
eq('default period = this month', resolvePeriod('how much did i spend', now), { label: 'this month', start: '2026-09-01', end: '2026-10-01' });
eq('last month', resolvePeriod('spend last month', now), { label: 'last month', start: '2026-08-01', end: '2026-09-01' });
eq('this week (7 days)', resolvePeriod('this week', now), { label: 'the last 7 days', start: '2026-09-09', end: '2026-09-16' });
eq('last week = prev Sun..Sat', resolvePeriod('last week', now), { label: 'last week', start: '2026-09-06', end: '2026-09-13' });
eq('today', resolvePeriod('today', now), { label: 'today', start: '2026-09-15', end: '2026-09-16' });
eq('yesterday', resolvePeriod('yesterday', now), { label: 'yesterday', start: '2026-09-14', end: '2026-09-15' });
eq('named past month', resolvePeriod('in july', now), { label: 'July', start: '2026-07-01', end: '2026-08-01' });
eq('named future month → last year', resolvePeriod('in december', now), { label: 'December', start: '2025-12-01', end: '2026-01-01' });
eq('ytd', resolvePeriod('this year', now), { label: 'this year', start: '2026-01-01', end: '2027-01-01' });
eq('since july', resolvePeriod('since july', now), { label: 'since July', start: '2026-07-01', end: '2026-09-16' });
eq('this weekend = most recent Sat–Sun', resolvePeriod('this weekend', now), { label: 'this weekend', start: '2026-09-12', end: '2026-09-14' });
eq('last 14 days', resolvePeriod('in the last 14 days', now), { label: 'the last 14 days', start: '2026-09-02', end: '2026-09-16' });

// ── spending ─────────────────────────────────────────────────────
kind('How much have I spent this month?', 'spend_total');
eq('spend total last month period', parseLocalIntent('what did I spend last month', now).period.label, 'last month');
kind('spending this weekend', 'spend_total');
kind('how many transactions this month', 'spend_total');
eq('spend category', kind('how much on groceries this month?', 'spend_category').category, 'groceries');
eq('spend category "for"', kind('what did I spend for dining last month', 'spend_category').category, 'dining');
eq('food', kind('what did I spend on food this month', 'spend_category').category, 'food');
eq('eating out', kind('how much have I spent eating out', 'spend_category').category, 'eating out');
eq('gas', kind('how much did I spend on gas', 'spend_category').category, 'gas');
eq('amazon goes through as a word (local.ts tries store then category)', kind('how much did I spend on Amazon', 'spend_category').category, 'amazon');
eq('spend merchant', kind('how much have I spent at costco this month', 'spend_merchant').merchant, 'costco');
eq('merchant + named month', kind('what did I spend at Grocer Mart in July', 'spend_merchant').period.label, 'July');
eq('spend merchant last time', kind("what did I spend at costco last time?", 'spend_merchant').lastOnly, true);
eq('merchant with apostrophe', kind("how much at trader joe's", 'spend_merchant').merchant, "trader joe's");
eq('how often → visits', kind('how often do I go to Coffee Corner', 'spend_merchant').visits, true);
eq('restaurants parsed as merchant word (local.ts falls to category)', kind('how much did I spend at restaurants in august', 'spend_merchant').merchant, 'restaurants');

// ── rankings / comparisons / averages ────────────────────────────
kind('Where does most of my money go?', 'top_categories');
kind('what did I spend the most on last month', 'top_categories');
eq('biggest', kind('biggest purchases this month', 'biggest_expenses').limit, 5);
eq('biggest is not one-off by default', kind('biggest purchases this month', 'biggest_expenses').oneOff, false);
eq('non-recurring negation → one-off', kind('What was my largest non recurring charge last month', 'biggest_expenses'), { kind: 'biggest_expenses', period: { label: 'last month', start: '2026-08-01', end: '2026-09-01' }, limit: 5, oneOff: true });
eq('one-off phrasing', kind('biggest one-off purchase last month', 'biggest_expenses').oneOff, true);
eq('largest subscription in period', kind('what was my largest subscription charge last month', 'subscriptions'), { kind: 'subscriptions', period: { label: 'last month', start: '2026-08-01', end: '2026-09-01' }, largest: true });
eq('most expensive subscription (no period)', kind("what's my most expensive subscription", 'subscriptions'), { kind: 'subscriptions', period: null, largest: true });
eq('subscriptions list', kind('what subscriptions am I paying for', 'subscriptions').largest, false);
eq('top n', kind('top 3 expenses last month', 'biggest_expenses').limit, 3);
kind('am I spending more than last month', 'spend_compare');
kind('how does this month compare to last month', 'spend_compare');
kind('why is my spending up', 'spend_compare');
eq('avg purchase', kind("what's my average grocery bill", 'average_spend'), { kind: 'average_spend', target: 'groceries', unit: 'purchase' });
eq('per week', kind('how much do I usually spend per week', 'average_spend').unit, 'week');
eq('per month on category', kind('how much do I spend on utilities a month', 'average_spend'), { kind: 'average_spend', target: 'utilities', unit: 'month' });

// ── lists ────────────────────────────────────────────────────────
eq('recent at merchant', kind('recent purchases at Mega Mart', 'recent_transactions').merchant, 'mega mart');
eq('what did I buy yesterday', kind('what did I buy yesterday', 'recent_transactions').period.label, 'yesterday');
kind('show me recent transactions', 'recent_transactions');

// ── income / cash flow ───────────────────────────────────────────
kind('how much did I make this month', 'income_total');
eq('income period', kind('income last month', 'income_total').period.label, 'last month');
kind('did I get paid this week', 'income_total');
kind('how much did I save last month', 'cash_flow');
kind('am I saving money this month', 'cash_flow');
kind("what's my income vs spending", 'cash_flow');
kind('how much have I saved this year', 'cash_flow');

// ── balances / debt / net worth ──────────────────────────────────
eq('balance named', kind("what's my checking balance", 'balance').account, 'checking');
eq('balance "in"', kind('how much is in savings', 'balance').account, 'savings');
eq('balance all', kind('what are my balances', 'balance').account, null);
eq('how much money do I have', kind('how much money do I have', 'balance').account, null);
eq('checking and savings → all cash', kind('how much do I have in checking and savings', 'balance').account, null);
eq('credit card balance', kind("what's my credit card balance", 'balance').account, 'credit card');
eq('owe on home loan', kind('what do I owe on the home loan', 'balance').account, 'home loan');
kind("what's my total debt", 'debt_total');
kind('how much do I owe', 'debt_total');
kind("what's my net worth?", 'net_worth');

// ── bills / payments / budget ────────────────────────────────────
eq('bills all', kind('what bills are due', 'upcoming_bills'), { kind: 'upcoming_bills', name: null, biggest: false, withinDays: null });
eq('bills named', kind('when is the mortgage due', 'upcoming_bills').name, 'mortgage');
eq('mortgage payment amount', kind('how much is my mortgage payment', 'upcoming_bills').name, 'mortgage');
eq('biggest bill', kind("what's my biggest bill", 'upcoming_bills').biggest, true);
eq('due this week', kind("what's due this week", 'upcoming_bills').withinDays, 7);
eq('did I pay mortgage', kind('did I pay the mortgage this month', 'payment_made').what, 'mortgage');
eq('card payment made', kind('is my card payment made', 'payment_made').what, 'card');
kind('how am I doing on my budget', 'budget_status');
eq('budget category', kind('am I over on dining', 'budget_status').category, 'dining');
eq('budget for groceries', kind("what's my budget for groceries", 'budget_status').category, 'groceries');
kind('am I on track this month', 'budget_status');
kind('how much is left this month', 'budget_status');

// ── cached-insight intents / meta ────────────────────────────────
eq('afford amount', kind('can I afford $500', 'affordability').amount, 500);
eq('afford k', kind('can I afford a 1.2k purchase', 'affordability').amount, 1200);
kind('how much cash after bills', 'affordability');
kind('when is my next paycheck', 'next_paycheck');
kind('any unusual charges this week', 'unusual');
kind('did anything get more expensive', 'unusual');
kind('hi', 'help');
kind('what can you do', 'help');
kind('how am I doing', 'briefing');
kind("what's new", 'briefing');
kind('give me a rundown', 'briefing');

// ── the laptop's plans, from the last sync ───────────────────────
eq('car', kind('when will my car be paid off', 'loan_payoff').loan, 'auto');
eq('mortgage', kind('when do I pay off the mortgage', 'loan_payoff').loan, 'mortgage');
eq('all loans', kind('when will I be debt free', 'loan_payoff').loan, null);
kind('how much is left on my loans', 'loan_payoff');
kind('how are my goals doing', 'goals');
eq('emergency fund', kind("how's my emergency fund", 'goals').emergency, true);
kind('am I on track to retire', 'retirement');
kind('how are my investments doing', 'investments');
kind("what's my portfolio worth", 'investments');
// ...and their neighbours stay where they were
kind('did I pay off the card this month', 'payment_made');
kind('did I pay the mortgage this month', 'payment_made');
kind('when is my car payment due', 'upcoming_bills');
kind('how much is in my retirement account', 'balance');
kind('how much is in my investment account', 'balance');
eq('advice on loans', parseLocalIntent('which loan should I pay off first', now), null);
eq('another age', parseLocalIntent('can I retire at 55', now), null);
eq('daily change', parseLocalIntent('are my stocks up today', now), null);

// ── must refuse: a wrong answer here looks exactly like a right one ──
// (mirrors backend/tests/test_ai_answers_responsive.py)
for (const q of [
  'how much did I spend besides groceries this month',
  'how much did I spend other than gas',
  'what did I spend apart from dining this month',
  'how much did I spend not counting groceries',
  'spending excluding shopping this month',
  'how much did I spend this month excluding the mortgage',
]) eq(`exclusion "${q}"`, parseLocalIntent(q, now), null);
kind('largest non recurring charge last month', 'biggest_expenses');     // the one negation it does know
for (const q of [
  'how much did I spend on groceries this morning',
  'what did I spend this semester',
]) eq(`unread time "${q}"`, parseLocalIntent(q, now), null);
for (const q of [
  'how much did I spend at Home',
  'how much did I spend at the store',
]) eq(`unread store "${q}"`, parseLocalIntent(q, now), null);
eq('A&W is a store', kind('how much did I spend at A&W', 'spend_merchant').merchant, 'a&w');
eq('Total Wine is a store', kind('how much did I spend at Total Wine', 'spend_merchant').merchant, 'total wine');
eq('purchases made at a store are not income', kind('how many purchases did I make at Costco this month', 'spend_merchant').merchant, 'costco');
kind('has my spending gone up', 'spend_compare');
kind('any price hikes', 'unusual');

// ── time ranges the phone used to collapse to "this month" ────────
eq('last 3 months', kind('how much did I spend on groceries in the last 3 months', 'spend_category').period, { label: 'the last 3 months', start: '2026-06-15', end: '2026-09-16' });
eq('past year', kind('how much did I spend in the past year', 'spend_total').period, { label: 'the last 12 months', start: '2025-09-15', end: '2026-09-16' });
eq('last quarter', kind('what did I spend last quarter', 'spend_total').period, { label: 'the last 90 days', start: '2026-06-17', end: '2026-09-16' });
eq('past month', kind('how much did I spend over the past month', 'spend_total').period, { label: 'the last 30 days', start: '2026-08-17', end: '2026-09-16' });
eq('last two weeks', kind('how much did I spend in the last two weeks', 'spend_total').period, { label: 'the last 2 weeks', start: '2026-09-01', end: '2026-09-16' });
eq('a week ago', kind('how much did I spend a week ago', 'spend_total').period, { label: 'the week ending Sep 8', start: '2026-09-02', end: '2026-09-09' });
eq('two months ago', kind('what did I spend two months ago', 'spend_total').period, { label: 'July', start: '2026-07-01', end: '2026-08-01' });
eq('this month, stated', kind('how much did I spend this month', 'spend_total').period, { label: 'this month', start: '2026-09-01', end: '2026-10-01' });

// ── unknown → null, never a confident wrong answer ────────────────
eq('advice question', parseLocalIntent('should I refinance my mortgage rate', now), null);
eq('empty', parseLocalIntent('   ', now), null);
eq('stocks', parseLocalIntent('what stock should I buy', now), null);
eq('weather', parseLocalIntent("what's the weather like", now), null);

// ── the conversation outlives the screen (src/ask/chatStore.ts) ──
{
  const C = await import('../src/ask/chatStore.ts');
  const s = () => C.useChatStore.getState();
  const texts = () => s().messages.map((m) => m.text);
  C.greet(s().epoch, 'offline hello', 'system');
  C.greet(s().epoch, 'briefing', 'laptop');
  C.greet(s().epoch, 'offline hello', 'system');
  eq('a briefing replaces the offline hello, not the reverse', texts(), ['briefing']);
  C.setDraft('half typed');
  C.setScrollY(120);
  const t = C.beginQuestion('q1');
  eq('asking clears the draft and follows the end', [s().draft, s().scrollY, s().busy], ['', null, true]);
  eq('history is what came before', t.history, [{ who: 'tusk', text: 'briefing' }]);
  eq('one question at a time', C.beginQuestion('q2'), null);
  C.greet(s().epoch, 'late briefing', 'laptop');
  eq('a late greeting leaves a begun chat alone', texts(), ['briefing', 'q1', '']);
  // No screen is mounted anywhere in this script.
  eq('the answer lands without a screen', C.finishQuestion(t, { text: 'a1', origin: 'laptop', q: 'q1' }), true);
  eq('answered', [texts(), s().busy, s().messages[2].pending ?? false], [['briefing', 'q1', 'a1'], false, false]);
  C.markRated(t.id, 'down');
  eq('rated', s().messages[2].rated, 'down');
  const late = C.beginQuestion('q3');
  const before = s().epoch;
  C.setDraft('x');
  C.forgetChat();
  eq('a wipe leaves nothing', [s().messages, s().draft, s().busy, s().scrollY], [[], '', false, null]);
  const next = C.beginQuestion('q4');
  eq('an answer from before the wipe is dropped', [C.finishQuestion(late, { text: 'old' }), s().busy, texts()], [false, true, ['q4', '']]);
  C.finishQuestion(next, { text: 'a4' });
  C.forgetChat();
  C.greet(before, 'old briefing', 'laptop');
  eq('so is a briefing', s().messages, []);
}

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
