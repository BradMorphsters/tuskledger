/**
 * src/state/keychain.ts: entries from older versions move to the place a
 * background refresh can read, without ever losing one. Run from mobile/:
 *   node scripts/test-keychain.mjs
 */
import { registerHooks } from 'node:module';

const t = (globalThis.__keychainTest = { items: new Map(), log: [] });
const stub = `const t = globalThis.__keychainTest;
  const at = (k, o) => (o?.keychainService ?? 'app') + '/' + k;
  export const AFTER_FIRST_UNLOCK = 0;
  export const WHEN_UNLOCKED_THIS_DEVICE_ONLY = 1;
  export const getItemAsync = async (k, o) => t.items.get(at(k, o)) ?? null;
  export const setItemAsync = async (k, v, o) => { if (t.full) throw new Error('no'); t.log.push('set'); t.items.set(at(k, o), v); };
  export const deleteItemAsync = async (k, o) => { t.log.push('delete'); t.items.delete(at(k, o)); };`;
registerHooks({
  resolve: (spec, ctx, next) => (spec === 'expo-secure-store'
    ? { url: `data:text/javascript,${encodeURIComponent(stub)}`, shortCircuit: true }
    : next(spec, ctx)),
});
const { getItem, setItem, deleteItem } = await import('../src/state/keychain.ts');

let failures = 0;
function eq(label, got, want) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
}
const items = () => Object.fromEntries(t.items);

t.items.set('app/token', 'abc');
t.full = true;
await getItem('token').catch(() => {});
eq('a failed move keeps the original', items(), { 'app/token': 'abc' });
t.full = false;
eq('an old entry is found', await Promise.all([getItem('token'), getItem('token')]), ['abc', 'abc']);
eq('and moved once, copy first', [items(), t.log], [{ 'tuskledger/token': 'abc' }, ['set', 'delete']]);

t.items.set('app/cursor', 'old');
await Promise.all([getItem('cursor'), setItem('cursor', 'new')]);
eq('a write during a move wins', items(), { 'tuskledger/token': 'abc', 'tuskledger/cursor': 'new' });

t.items.set('app/token', 'stale');
await deleteItem('token');
eq('deleting leaves nothing to come back', await getItem('token'), null);

if (failures) process.exit(1);
console.log('ALL PASS');
