/**
 * Demo mode in the browser.
 *
 * The server picks the database from the `fintrack_mode` cookie, but what
 * this browser remembers (retirement answers, tax rates, paid bills, pinned
 * transactions) belongs to the owner. While the demo is on, those reads and
 * writes go to keys of their own, so real answers never show up in it and
 * demo edits never leak back out.
 */
const PREFIX = 'demo:'
const SHARED = new Set(['tuskledger-theme'])   // light/dark is not personal

export function isDemoMode() {
  return typeof document !== 'undefined'
    && document.cookie.split(';').some(c => c.trim() === 'fintrack_mode=demo')
}

/** `storage` with every key moved under `demo:`, applied in place. */
export function separateStorage(storage = window.localStorage) {
  const proto = Object.getPrototypeOf(storage)
  const originals = {}
  for (const method of ['getItem', 'setItem', 'removeItem']) {
    const original = proto[method]
    originals[method] = original
    proto[method] = function (key, ...rest) {
      const own = this === storage && !SHARED.has(String(key))
      return original.call(this, own ? PREFIX + key : key, ...rest)
    }
  }
  return () => Object.assign(proto, originals)
}
