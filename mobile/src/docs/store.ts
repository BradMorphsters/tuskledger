/**
 * The laptop's documents on the phone: one JSON blob each in the `meta`
 * table (like insights/store.ts, so no SCHEMA_VERSION bump) and the same in
 * memory for screens.
 *
 *   const { data, fetchedAt, state } = useDoc('loans');
 *
 * They are fetched after a sync, at most every 15 minutes unless the user
 * pulls to refresh. resetMirror() wipes them along with the mirror, which
 * covers unpairing, a revoked token, resync and the demo switch.
 */
import { create } from 'zustand';
import { getMeta, setMeta } from '../db/sqlite';
import { fetchDocs } from '../sync/api';
import {
  DOC_KEYS,
  docState,
  mergeDocs,
  parseCached,
  shouldFetch,
  type DocMap,
  type DocState,
  type Support,
} from './logic';
import type { DocData, DocKey } from './types';

/** resetMirror() deletes every meta key that starts with 'doc'. */
const metaKey = (key: DocKey) => `doc_${key}_v1`;
const CHECKED_KEY = 'docs_checked_at';

interface DocsStore {
  docs: DocMap;
  support: Support;
  hydrated: boolean;
  fetching: boolean;
}

export const useDocsStore = create<DocsStore>(() => ({
  docs: {},
  support: 'unknown',
  hydrated: false,
  fetching: false,
}));

/** Bumped by a wipe, so an answer already on its way isn't kept. */
let epoch = 0;
let checkedAt: number | null = null;
let wanted = false;
let hydration: Promise<void> | null = null;
let inflight: Promise<void> | null = null;

/** Read the last copies from SQLite, once. */
export function hydrateDocs(): Promise<void> {
  hydration ??= (async () => {
    const started = epoch;
    try {
      const [checked, ...raw] = await Promise.all([
        getMeta(CHECKED_KEY),
        ...DOC_KEYS.map((k) => getMeta(metaKey(k))),
      ]);
      if (epoch !== started) return;
      checkedAt = checked ? Number(checked) : null;
      const docs = Object.fromEntries(
        DOC_KEYS.map((k, i) => [k, parseCached(k, raw[i])]).filter(([, doc]) => doc !== null),
      ) as DocMap;
      useDocsStore.setState({ docs });
    } catch {
      // Unreadable: the next fetch fills it in again.
    } finally {
      useDocsStore.setState({ hydrated: true });
    }
  })();
  return hydration;
}

/** Make the next refreshDocs() fetch, however recent the last one was. */
export function wantFreshDocs(): void {
  wanted = true;
}

/** Fetch if it is time to. Never throws: a sync doesn't depend on this. */
export function refreshDocs(): Promise<void> {
  inflight ??= run().finally(() => {
    inflight = null;
  });
  return inflight;
}

async function run(): Promise<void> {
  await hydrateDocs();
  if (!shouldFetch(checkedAt, Date.now(), wanted)) return;
  const started = epoch;
  useDocsStore.setState({ fetching: true });
  try {
    const res = await fetchDocs(DOC_KEYS);
    // Wiped meanwhile, perhaps for the demo data: that answer is the wrong one.
    if (epoch !== started) return await run();
    const { docs, changed, support } = mergeDocs(useDocsStore.getState().docs, res);
    useDocsStore.setState({ docs, support });
    checkedAt = Date.now();
    wanted = false;
    const drop = res === null ? DOC_KEYS : [];
    await Promise.all([
      setMeta(CHECKED_KEY, String(checkedAt)),
      ...changed.map((k) => setMeta(metaKey(k), JSON.stringify(docs[k]))),
      ...drop.map((k) => setMeta(metaKey(k), '')),
    ]);
    // A wipe during those writes ran before some of them.
    if (epoch !== started) await eraseSaved();
  } catch (e) {
    // Unreachable, or an error on the laptop: keep what we have and try
    // again on the next sync.
    if (__DEV__) console.warn('[docs] fetch failed:', e);
  } finally {
    useDocsStore.setState({ fetching: false });
  }
}

async function eraseSaved(): Promise<void> {
  await Promise.all([CHECKED_KEY, ...DOC_KEYS.map(metaKey)].map((k) => setMeta(k, '')));
}

/** Forget the copies in memory. Only for resetMirror(), which owns the wipe. */
export function forgetDocs(): void {
  epoch += 1;
  checkedAt = null;
  wanted = true;
  useDocsStore.setState({ docs: {}, support: 'unknown' });
}

export interface DocResult<K extends DocKey> {
  data: DocData[K] | null;
  /** When the laptop built it; pass to formatRelative(). */
  fetchedAt: string | null;
  /** 'ready' whenever there is a copy, however old. */
  state: DocState;
}

export function useDoc<K extends DocKey>(key: K): DocResult<K> {
  const doc = useDocsStore((s) => s.docs[key]);
  const hydrated = useDocsStore((s) => s.hydrated);
  const fetching = useDocsStore((s) => s.fetching);
  return {
    data: doc ? (doc.data as DocData[K]) : null,
    fetchedAt: doc?.fetchedAt ?? null,
    state: docState(doc != null, hydrated, fetching),
  };
}
