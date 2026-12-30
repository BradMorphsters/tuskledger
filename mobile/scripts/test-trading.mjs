/**
 * Agent trading on the phone: signatures, wording, and above all what
 * happens when a decision's answer gets lost. Plain Node, from mobile/:
 *   node scripts/test-trading.mjs
 * No network and no real orders: the laptop here is a function.
 */
import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { registerHooks } from 'node:module';

const stub = `const items = new Map();
  const at = (k, o) => (o?.keychainService ?? 'app') + '/' + k;
  export const AFTER_FIRST_UNLOCK = 0;
  export const WHEN_UNLOCKED_THIS_DEVICE_ONLY = 1;
  export const getItemAsync = async (k, o) => items.get(at(k, o)) ?? null;
  export const setItemAsync = async (k, v, o) => { items.set(at(k, o), v); };
  export const deleteItemAsync = async (k, o) => { items.delete(at(k, o)); };`;
registerHooks({
  resolve: (spec, ctx, next) => (spec === 'expo-secure-store'
    ? { url: `data:text/javascript,${encodeURIComponent(stub)}`, shortCircuit: true }
    : next(/^\.\.?\//.test(spec) && !/\.\w+$/.test(spec) ? `${spec}.ts` : spec, ctx)),
});
const { sha256, sign, utf8, decisionMessage } = await import('../src/trading/sign.ts');
const L = await import('../src/trading/logic.ts');
const { decide, turnOnApprovals, Refused, Unsure } = await import('../src/trading/api.ts');
const { loadApprovalKey, saveApprovalKey } = await import('../src/trading/key.ts');
const { clearTrading, refreshTrading, useTradingStore, waitingNow } = await import('../src/trading/store.ts');
const { NetworkError } = await import('../src/sync/api.ts');
const { clearAllPairing, savePairedHost, saveToken } = await import('../src/sync/storage.ts');

let failures = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`PASS  ${name}`);
  } catch (e) {
    failures++;
    console.log(`FAIL  ${name}\n      ${e.message}`);
  }
}

// ── Hashing ──
await test('SHA-256 and HMAC agree with Node at every length around a block', () => {
  for (let n = 0; n < 200; n++) {
    const data = randomBytes(n);
    assert.equal(Buffer.from(sha256(data)).toString('hex'), createHash('sha256').update(data).digest('hex'));
    const key = randomBytes(n).toString('base64url');
    const text = `${data.toString('base64')} – é 🐘`;
    assert.equal(sign(key, text), createHmac('sha256', key).update(text).digest('hex'));
  }
  assert.deepEqual([...utf8('a é 🐘%')], [...Buffer.from('a é 🐘%')]);
});
await test('a signature the laptop makes too (backend/tests/test_mobile_trading.py)', () => {
  assert.equal(
    sign('test-key', decisionMessage('approve', 'abc123def456', 'Buy 10 shares of ZZZQ, at most $2.50 each', 'c-1')),
    '1f0956687be318342c96990a7501134929f08d48d2e6cea9cf207e5be462ddda');
});

// ── Wording ──
await test('only the approval code is taken', () => {
  const key = 'a'.repeat(43);
  assert.deepEqual(L.parseApprovalCode(`tuskledger://approvals?phone=3&key=${key}`), { phone: 3, key });
  for (const bad of ['tuskledger://pair?host=x&port=8000&code=ABCD2345', `tuskledger://approvals?phone=3&key=${key}x`,
    `https://x/approvals?phone=3&key=${key}`, '']) assert.equal(L.parseApprovalCode(bad), null);
});
await test('time left runs on from when the laptop answered', () => {
  assert.equal(L.secondsLeft({ seconds_left: 100 }, 1000, 31_000), 70);
  assert.equal(L.secondsLeft({ seconds_left: 100 }, 1000, 999_000), 0);
  assert.equal(L.timeLeftText(7200), '2 h left to approve');
  assert.equal(L.timeLeftText(3700), '1 h 2 min left to approve');
  assert.equal(L.timeLeftText(61), '2 min left to approve');
  assert.equal(L.timeLeftText(0), 'Too old to approve now');
});
await test('the bot says what stops it, most serious first', () => {
  const bot = { state: 'active', connected: true, places_orders: true, automatic: true, daily_time_et: '10:00' };
  assert.equal(L.botLine(bot).detail, 'Looks for trades at 10:00 AM Eastern on market days.');
  assert.equal(L.botLine({ ...bot, daily_time_et: '13:05' }).detail, 'Looks for trades at 1:05 PM Eastern on market days.');
  assert.equal(L.botLine({ ...bot, state: 'paused' }).title, 'Paused');
  assert.equal(L.botLine({ ...bot, state: 'paused', connected: false }).title, 'Not connected to Robinhood');
  assert.match(L.botLine({ ...bot, places_orders: false }).detail, /not sent to Robinhood/);
});

// ── The laptop, as a function of the path ──
const HOST = { baseUrl: 'http://192.168.1.42:8000', hostId: 'me', hostname: 'laptop' };
const KEY = 'k'.repeat(43);
const ORDER = {
  id: 'abc123def456', ticker: 'ZZZQ', side: 'buy', terms: 'Buy 10 shares of ZZZQ, at most $2.50 each', about: 25,
  why: '', cautions: [], state: 'waiting', seconds_left: 600, created_at: '', decided_at: null,
};
let laptop = {};
let calls = [];
const DEAD = Symbol('connection lost');
globalThis.fetch = async (url, init = {}) => {
  const path = new URL(url).pathname.replace('/api/mobile/trading', '');
  const body = init.body && JSON.parse(init.body);
  if (path === '/api/mobile/hello') {
    if (laptop.away) throw new Error('unreachable');
    return { ok: true, status: 200, json: async () => ({ host_id: 'me' }) };
  }
  calls.push({ path, body });
  const answer = await laptop[path]?.(body);
  if (answer === DEAD) throw new Error('lost');
  const { status = 200, ...rest } = answer ?? { status: 404, detail: 'Not Found' };
  return { ok: status < 400, status, json: async () => rest };
};
const { forgetRoute } = await import('../src/sync/connect.ts');
async function given(paths) {
  forgetRoute();
  calls = [];
  laptop = { '/challenge': () => ({ device_id: 3, challenge: 'c-1' }), ...paths };
  await savePairedHost(HOST);
  await saveToken('token');
  await saveApprovalKey(KEY);
}
const DECIDE = `/orders/${ORDER.id}/decide`;
const LOOK = `/orders/${ORDER.id}`;
const QUICK = [1, 1, 1];
const sent = () => calls.filter((c) => c.path === DECIDE).length;

await test('an approval is signed over the words on the screen', async () => {
  await given({ [DECIDE]: () => ({ outcome: 'filled', reason: '', order: ORDER }) });
  assert.equal((await decide(ORDER, 'approve')).outcome, 'filled');
  assert.deepEqual(calls[1].body, {
    action: 'approve', challenge: 'c-1',
    signature: createHmac('sha256', KEY).update(['tusk-order-v1', 'approve', ORDER.id, ORDER.terms, 'c-1'].join('\n')).digest('hex'),
  });
  assert.ok(!JSON.stringify(calls).includes(KEY));
});
await test('two taps at once send one request', async () => {
  await given({ [DECIDE]: () => new Promise((r) => setTimeout(() => r({ outcome: 'filled' }), 30)) });
  const both = await Promise.allSettled([decide(ORDER, 'approve'), decide(ORDER, 'approve')]);
  assert.deepEqual(both.map((r) => r.status), ['fulfilled', 'rejected']);
  assert.equal(both[1].reason.code, 'busy');
  assert.equal(sent(), 1);
});
await test('a laptop that is away gets nothing, now or later', async () => {
  await given({ away: true });
  await assert.rejects(decide(ORDER, 'approve'), (e) => e instanceof NetworkError && !e.maybeSent);
  laptop.away = false;
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(calls.length, 0);
});
await test('a connection lost before the approval itself is not "may have been sent"', async () => {
  await given({ '/challenge': () => DEAD });
  await assert.rejects(decide(ORDER, 'approve'), (e) => e instanceof NetworkError && !e.maybeSent);
});
await test('an answer that got lost is looked up, never sent again', async () => {
  const states = ['placing', 'sent'];
  await given({ [DECIDE]: () => DEAD, [LOOK]: () => ({ ...ORDER, state: states.shift() }) });
  assert.equal((await decide(ORDER, 'approve', QUICK)).outcome, 'sent');
  assert.equal(sent(), 1);
});
await test('lost, and the order is still waiting: it never arrived', async () => {
  await given({ [DECIDE]: () => DEAD, [LOOK]: () => ORDER });
  assert.equal((await decide(ORDER, 'approve', QUICK)).outcome, 'waiting');
  assert.equal(sent(), 1);
});
await test('lost, and no way to look: says it may have gone', async () => {
  await given({ [DECIDE]: () => DEAD, [LOOK]: () => DEAD });
  await assert.rejects(decide(ORDER, 'approve', QUICK), Unsure);
  await given({ [DECIDE]: () => ({ status: 500 }), [LOOK]: () => ({ ...ORDER, state: 'placing' }) });
  await assert.rejects(decide(ORDER, 'approve', QUICK), Unsure);
  assert.equal(sent(), 1);
});
await test("the laptop's refusals arrive in its words", async () => {
  await given({ [DECIDE]: () => ({ status: 409, detail: { code: 'expired', message: 'Too old.' } }) });
  await assert.rejects(decide(ORDER, 'approve'), (e) => e instanceof Refused && e.code === 'expired' && e.message === 'Too old.');
  assert.equal(await loadApprovalKey(), KEY);
});
await test('turned off on the laptop: the key goes', async () => {
  await given({ [DECIDE]: () => ({ status: 403, detail: { code: 'not_allowed', message: '' } }) });
  await assert.rejects(decide(ORDER, 'approve'), Refused);
  assert.equal(await loadApprovalKey(), null);
});
await test('unpairing takes the key along', async () => {
  await given({});
  await clearAllPairing();
  assert.equal(await loadApprovalKey(), null);
});
await test('a scanned key is kept only once the laptop has accepted it', async () => {
  const other = 'n'.repeat(43);
  await given({ '/turn-on': () => ({ status: 403, detail: { code: 'setup_failed', message: 'No.' } }) });
  await assert.rejects(turnOnApprovals(`tuskledger://approvals?phone=3&key=${other}`), Refused);
  assert.equal(await loadApprovalKey(), KEY);
  await assert.rejects(turnOnApprovals(`tuskledger://approvals?phone=4&key=${other}`), (e) => e.code === 'other_phone');
  laptop['/turn-on'] = () => ({ can_approve: true });
  await turnOnApprovals(`tuskledger://approvals?phone=3&key=${other}`);
  assert.equal(await loadApprovalKey(), other);
});

// ── What the screens read ──
const OVERVIEW = { as_of: '', can_approve: true, bot: {}, waiting: [ORDER], recent: [] };
await test('orders drop out when their time is up, also without the laptop', async () => {
  await given({ '': () => OVERVIEW });
  await refreshTrading();
  const s = useTradingStore.getState();
  assert.equal(s.canApprove, true);
  assert.equal(waitingNow(s).length, 1);
  assert.equal(waitingNow(s, s.fetchedAt + 601_000).length, 0);
});
await test('allowed by the laptop but without the key: look only', async () => {
  await given({ '': () => OVERVIEW });
  const { forgetApprovalKey } = await import('../src/trading/key.ts');
  await forgetApprovalKey();
  await refreshTrading();
  assert.equal(useTradingStore.getState().canApprove, false);
});
await test('offline, demo mode and an older laptop are told apart', async () => {
  await given({ away: true });
  await refreshTrading();
  assert.equal(useTradingStore.getState().status, 'offline');
  await given({});
  await refreshTrading();
  assert.equal(useTradingStore.getState().status, 'old_laptop');
  await given({ '': () => ({ status: 403, detail: { code: 'demo', message: '' } }) });
  await refreshTrading();
  assert.equal(useTradingStore.getState().status, 'demo');
  assert.equal(useTradingStore.getState().data, null);
});
await test('an answer from before unpairing is dropped', async () => {
  await given({ '': () => new Promise((r) => setTimeout(() => r(OVERVIEW), 20)) });
  const old = refreshTrading();
  clearTrading();
  await old;
  assert.equal(useTradingStore.getState().data, null);
});

if (failures) process.exit(1);
console.log('ALL PASS');
process.exit(0);
