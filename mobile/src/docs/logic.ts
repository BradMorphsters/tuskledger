/**
 * What to keep, when to ask again, and how to read what was cached.
 * Pure: no React Native or database imports (scripts/test-docs.mjs).
 */
import type { BillPayment, BillsDoc, DocData, DocKey, DocsResponse } from './types';

/** The response shape this app understands (docs_version). */
export const SUPPORTED_DOCS_VERSION = 1;

/** The shape of each document this app understands. */
export const SUPPORTED_VERSION: Record<DocKey, number> = {
  recurring: 1,
  cashflow: 1,
  loans: 1,
  goals: 1,
  paychecks: 1,
  retirement: 1,
  investments: 1,
  research: 1,
  bills: 1,
  account_history: 1,
};

export const DOC_KEYS = Object.keys(SUPPORTED_VERSION) as DocKey[];

/** Automatic syncs run every five minutes; the documents cost more. */
export const AUTO_REFRESH_MS = 15 * 60_000;

export interface CachedDoc<K extends DocKey = DocKey> {
  version: number;
  /** When the laptop built it: UTC without a zone, as the laptop sends it. */
  fetchedAt: string;
  data: DocData[K];
}

export type DocMap = { [K in DocKey]?: CachedDoc<K> };

/**
 * What the laptop last said about documents.
 *   unknown      hasn't answered yet
 *   supported    sent some
 *   old-laptop   has no such endpoint
 *   old-phone    sent a shape newer than this app
 */
export type Support = 'unknown' | 'supported' | 'old-laptop' | 'old-phone';

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Is it time to fetch? `wanted` is a pull-to-refresh or a forced resync.
 * A clock that moved backwards counts as time, or it could block for days.
 */
export function shouldFetch(lastMs: number | null, nowMs: number, wanted: boolean): boolean {
  if (wanted || lastMs === null || !Number.isFinite(lastMs)) return true;
  const age = nowMs - lastMs;
  return age < 0 || age >= AUTO_REFRESH_MS;
}

export interface Merged {
  docs: DocMap;
  /** The ones that are new, to be written to disk. */
  changed: DocKey[];
  support: Support;
}

/**
 * Take in a response. `null` is a 404: the laptop has no documents, so none
 * are kept. A document that failed, or whose shape is unknown, leaves the
 * earlier copy and its timestamp alone.
 */
export function mergeDocs(prev: DocMap, res: DocsResponse | null): Merged {
  if (res === null) return { docs: {}, changed: [], support: 'old-laptop' };
  if (res.docs_version !== SUPPORTED_DOCS_VERSION || !isObject(res.docs)) {
    return { docs: prev, changed: [], support: 'old-phone' };
  }
  const docs: Record<string, CachedDoc> = { ...(prev as Record<string, CachedDoc>) };
  const changed: DocKey[] = [];
  for (const key of DOC_KEYS) {
    const d = res.docs[key];
    if (!d || !d.ok || d.version !== SUPPORTED_VERSION[key] || !isObject(d.data)) continue;
    docs[key] = { version: d.version, fetchedAt: res.generated_at, data: d.data as unknown as DocData[DocKey] };
    changed.push(key);
  }
  return { docs: docs as DocMap, changed, support: 'supported' };
}

/** A copy read from disk, or null if it is damaged or from another version. */
export function parseCached<K extends DocKey>(key: K, raw: string | null): CachedDoc<K> | null {
  if (!raw) return null;
  try {
    const v: unknown = JSON.parse(raw);
    if (!isObject(v) || v.version !== SUPPORTED_VERSION[key]) return null;
    if (typeof v.fetchedAt !== 'string' || !isObject(v.data)) return null;
    return v as unknown as CachedDoc<K>;
  } catch {
    return null;
  }
}

export type DocState = 'ready' | 'missing' | 'loading';

/** An old copy beats a spinner; a spinner needs something to wait for. */
export function docState(has: boolean, hydrated: boolean, fetching: boolean): DocState {
  if (has) return 'ready';
  return !hydrated || fetching ? 'loading' : 'missing';
}

/** What to tell someone who opened a screen whose document isn't there. */
export function missingCopy(support: Support): { title: string; message: string } {
  switch (support) {
    case 'old-laptop':
      return {
        title: 'Your laptop needs an update',
        message: 'Update Tusk Ledger on your laptop, then pull down to sync.',
      };
    case 'old-phone':
      return {
        title: 'This app needs an update',
        message: 'Your laptop is running a newer version than this app can read.',
      };
    case 'supported':
      return {
        title: "Your laptop couldn't prepare this",
        message: 'Pull down to try again. The laptop log has the details.',
      };
    default:
      return { title: 'Not synced yet', message: 'Pull down to sync from your laptop.' };
  }
}

/**
 * The payment status of a mirrored bill, or null when the document is about
 * another due date (the two are fetched at different times).
 */
export function billPayment(
  doc: BillsDoc | null,
  bill: { id: string; due_date: string },
): BillPayment | null {
  const p = doc?.bills[bill.id];
  return p && p.due_date === bill.due_date ? p : null;
}

/** Nothing more is needed by the due date, so it can't be overdue. */
export function billIsSettled(p: BillPayment | null): boolean {
  return p?.status === 'paid' || p?.status === 'minimum_met';
}
