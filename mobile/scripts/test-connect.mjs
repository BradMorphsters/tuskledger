/**
 * src/sync/connect.ts and api.ts: which address the phone uses, and that the
 * token only ever goes to the paired laptop. Plain Node, from mobile/:
 *   node scripts/test-connect.mjs
 */
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

const stub = `const items = new Map();
  export const AFTER_FIRST_UNLOCK = 0;
  export const WHEN_UNLOCKED_THIS_DEVICE_ONLY = 1;
  export const getItemAsync = async (k) => items.get(k) ?? null;
  export const setItemAsync = async (k, v) => { items.set(k, v); };
  export const deleteItemAsync = async (k, o) => { if (o) items.delete(k); };`;
registerHooks({
  resolve: (spec, ctx, next) => (spec === 'expo-secure-store'
    ? { url: `data:text/javascript,${encodeURIComponent(stub)}`, shortCircuit: true }
    : next(/^\.\.?\//.test(spec) && !/\.\w+$/.test(spec) ? `${spec}.ts` : spec, ctx)),
});
const { findLaptop, forgetMiss, forgetRoute, laptopAnswers } = await import('../src/sync/connect.ts');
const { fetchManifest, NetworkError } = await import('../src/sync/api.ts');
const { loadPairedHost, savePairedHost, saveToken } = await import('../src/sync/storage.ts');

const HOME = 'http://192.168.1.42:8000';
const AWAY = 'http://100.101.102.103:8000';
const ID = 'my-laptop';
const HOST = { baseUrl: HOME, remoteUrl: AWAY, hostId: ID, hostname: 'laptop' };

/** address → { id, ms, remote_url }. An address not listed never answers. */
let network = {};
let calls = [];
globalThis.fetch = (url, init = {}) => {
  const { origin, pathname } = new URL(url);
  calls.push({ origin, pathname, token: init.headers?.['X-Device-Token'] });
  return new Promise((resolve, reject) => {
    init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
    const peer = network[origin];
    if (!peer) return;
    setTimeout(() => {
      const body = { host_id: peer.id, hostname: 'laptop', remote_url: peer.remote_url };
      resolve({ ok: !peer.status, status: peer.status ?? 200, json: async () => body });
    }, peer.ms ?? 5);
  });
};
const on = (n) => { network = n; calls = []; forgetRoute(); };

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

await test('at home with Tailscale on, Tailscale is used even when it answers second', async () => {
  on({ [HOME]: { id: ID }, [AWAY]: { id: ID, ms: 200 } });
  assert.equal(await findLaptop(HOST), AWAY);
});
await test('at home with Tailscale off, the home address is used without a long wait', async () => {
  on({ [HOME]: { id: ID } });
  const start = Date.now();
  assert.equal(await findLaptop(HOST), HOME);
  assert.ok(Date.now() - start < 1500);
});
await test('away from home, a slow Tailscale is waited for', async () => {
  on({ [AWAY]: { id: ID, ms: 3500 } });
  assert.equal(await findLaptop(HOST), AWAY);
});
await test('a phone that has no Tailscale address yet uses the home one', async () => {
  on({ [HOME]: { id: ID } });
  assert.equal(await findLaptop({ ...HOST, remoteUrl: undefined }), HOME);
});
await test('the answer is reused, and asked again after forgetRoute', async () => {
  on({ [AWAY]: { id: ID } });
  await Promise.all([findLaptop(HOST), findLaptop(HOST)]);
  await findLaptop(HOST);
  assert.equal(calls.length, 2);
  on({ [HOME]: { id: ID } });
  assert.equal(await findLaptop(HOST), HOME);
});

await test('offline, only the first request waits; a sync looks again', async () => {
  on({});
  assert.equal(await findLaptop(HOST), null);
  const asked = calls.length;
  const start = Date.now();
  await Promise.all([findLaptop(HOST), findLaptop(HOST)]);
  assert.ok(Date.now() - start < 50);
  assert.equal(calls.length, asked);
  network = { [AWAY]: { id: ID } };
  forgetMiss();
  assert.equal(await findLaptop(HOST), AWAY);
  const found = calls.length;
  forgetMiss(); // an address that answered stays
  await findLaptop(HOST);
  assert.equal(calls.length, found);
});
await test('a short wait gives up, and the check it began still counts', async () => {
  await savePairedHost(HOST);
  on({ [AWAY]: { id: ID, ms: 400 } });
  assert.equal(await laptopAnswers(100), false);
  assert.equal(await laptopAnswers(1000), true);
  assert.equal(calls.length, 2);
});

await saveToken('secret');
await test("a stranger at the laptop's address never gets the token", async () => {
  await savePairedHost(HOST);
  on({ [HOME]: { id: 'someone-else' }, [AWAY]: { status: 404 } });
  await assert.rejects(fetchManifest(), NetworkError);
  assert.equal(calls.length, 2);
  assert.ok(calls.every((c) => c.pathname === '/api/mobile/hello' && !c.token));
});
await test('the token goes to the laptop once it has said who it is', async () => {
  on({ [AWAY]: { id: ID } });
  await fetchManifest();
  assert.deepEqual(calls.filter((c) => c.token), [{ origin: AWAY, pathname: '/api/mobile/manifest', token: 'secret' }]);
});
await test('an older pairing learns the Tailscale address, and keeps it while Tailscale is off', async () => {
  await savePairedHost({ baseUrl: HOME, hostId: ID, hostname: 'laptop' });
  on({ [HOME]: { id: ID, remote_url: AWAY } });
  await fetchManifest();
  assert.deepEqual(await loadPairedHost(), HOST);
  on({ [HOME]: { id: ID, remote_url: null } });
  await fetchManifest();
  assert.deepEqual(await loadPairedHost(), HOST);
});
await test('while pairing, the scanned address is used as it is and fills in the rest', async () => {
  await savePairedHost({ baseUrl: HOME, hostId: '', hostname: '' });
  on({ [HOME]: { id: ID, remote_url: AWAY } });
  await fetchManifest();
  assert.deepEqual(await loadPairedHost(), HOST);
});

if (failures) process.exit(1);
console.log('ALL PASS');
process.exit(0);
