/**
 * SecureStore for everything the app keeps in it: one place that decides
 * when the entries can be read.
 */
import * as SecureStore from 'expo-secure-store';

/**
 * Readable once the phone has been unlocked since it was switched on. The
 * default is "only while unlocked", which would leave a background refresh
 * (sync/background.ts) without the token, and unable to tell whether the app
 * lock is on, whenever the screen is locked.
 */
const OPTIONS: SecureStore.SecureStoreOptions = {
  keychainService: 'tuskledger',
  keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK,
};

// One at a time, so a read that is moving an old entry can't overlap a write.
let queue: Promise<unknown> = Promise.resolve();
function inTurn<T>(work: () => Promise<T>): Promise<T> {
  const run = queue.then(work);
  queue = run.catch(() => {});
  return run;
}

export const setItem = (key: string, value: string) =>
  inTurn(async () => {
    await SecureStore.setItemAsync(key, value, OPTIONS);
    await SecureStore.deleteItemAsync(key); // an entry from before OPTIONS
  });

/**
 * For what only ever happens with the phone in the owner's hand: readable
 * only while it is unlocked, and never part of a backup or a new phone.
 */
export const PRIVATE: SecureStore.SecureStoreOptions = {
  keychainService: 'tuskledger-private',
  keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
};

export const setPrivateItem = (key: string, value: string) =>
  inTurn(() => SecureStore.setItemAsync(key, value, PRIVATE));
export const getPrivateItem = (key: string) => inTurn(() => SecureStore.getItemAsync(key, PRIVATE));

export const deleteItem = (key: string, options = OPTIONS) =>
  inTurn(async () => {
    await SecureStore.deleteItemAsync(key, options);
    await SecureStore.deleteItemAsync(key);
  });

/**
 * Entries saved before OPTIONS existed are moved on first read. iOS can't
 * change how an existing entry is protected, hence a second place. The copy
 * is made before the original goes, so a crash can't lose the pairing.
 */
export const getItem = (key: string) =>
  inTurn(async () => {
    const value = await SecureStore.getItemAsync(key, OPTIONS);
    if (value != null) return value;
    const old = await SecureStore.getItemAsync(key);
    if (old != null) {
      await SecureStore.setItemAsync(key, old, OPTIONS);
      await SecureStore.deleteItemAsync(key);
    }
    return old;
  });
