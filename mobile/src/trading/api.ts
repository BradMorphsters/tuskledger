/**
 * Requests to /api/mobile/trading, and the only ones in the app that can
 * move money. Nothing here is retried or queued: an Approve either goes out
 * now, on the owner's tap, or not at all.
 */
import { authedFetch, NetworkError } from '../sync/api';
import { forgetApprovalKey, loadApprovalKey, saveApprovalKey } from './key';
import { isAnswer, parseApprovalCode } from './logic';
import { decisionMessage, setupMessage, sign } from './sign';
import type { Decided, Order, Positions, TradingOverview } from './types';

const BASE = '/api/mobile/trading';

/** The laptop said no. `code` is one of the codes in mobile_trading.py. */
export class Refused extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'Refused';
    this.code = code;
  }
}

/** The connection broke after an Approve or Reject went out. */
export class Unsure extends Error {
  constructor() {
    super("The connection dropped before your laptop answered, so the order may have gone through. Check the Robinhood app, or this screen once your laptop can be reached.");
    this.name = 'Unsure';
  }
}

async function call<T>(path: string, body?: object, timeoutMs = 10_000): Promise<T> {
  const res = await authedFetch(`${BASE}${path}`, {
    ...(body && {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
    timeoutMs,
  });
  if (res.ok) return (await res.json()) as T;
  const detail = (await res.json().catch(() => null))?.detail;
  if (detail?.code) throw new Refused(detail.code, detail.message);
  if (res.status === 404) throw new Refused('old_laptop', 'Your laptop needs an update before this works.');
  throw new Refused('failed', `Your laptop had a problem (${res.status}).`);
}

export const fetchTrading = () => call<TradingOverview>('');
/** Slower: the laptop asks Robinhood for prices. */
export const fetchPositions = () => call<Positions>('/positions', undefined, 25_000);
export const fetchOrder = (id: string) => call<Order>(`/orders/${encodeURIComponent(id)}`, undefined, 20_000);

const newChallenge = () => call<{ device_id: number; challenge: string }>('/challenge', {});

/** Use a scanned code. The key is kept only once the laptop has accepted it. */
export async function turnOnApprovals(scanned: string): Promise<void> {
  const code = parseApprovalCode(scanned);
  if (!code) throw new Refused('wrong_code', "That isn't an approval code. Look for “Approve from your phone” on the Agent Trading page.");
  const { device_id, challenge } = await newChallenge();
  if (device_id !== code.phone) throw new Refused('other_phone', 'That code is for another phone. Pick this one on your laptop.');
  await call('/turn-on', { challenge, signature: sign(code.key, setupMessage(device_id, challenge)) });
  await saveApprovalKey(code.key);
}

export type Action = 'approve' | 'reject';

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
/** After a dropped connection, how long to wait before each look at the order. */
const LOOK_AGAIN_MS = [1000, 3000, 6000, 10_000];

let busy = false;

/**
 * Approve or reject `order`, as the owner sees it: the signature covers
 * order.terms, and the laptop refuses if its own order reads differently.
 *
 * Throws Refused (nothing was sent), NetworkError (never left the phone) or
 * Unsure (it may have).
 */
export async function decide(order: Order, action: Action, lookAgain = LOOK_AGAIN_MS): Promise<Decided> {
  if (busy) throw new Refused('busy', 'Still working on the last one.');
  busy = true;
  try {
    const key = await loadApprovalKey();
    if (!key) throw new Refused('not_allowed', "This phone can't approve orders yet.");
    const { challenge } = await newChallenge().catch((e) => {
      // Only the decision itself matters for "may have been sent".
      throw e instanceof NetworkError ? new NetworkError(e.message) : e;
    });
    const signature = sign(key, decisionMessage(action, order.id, order.terms, challenge));
    try {
      return await call<Decided>(`/orders/${encodeURIComponent(order.id)}/decide`, { action, challenge, signature }, 75_000);
    } catch (e) {
      if (e instanceof Refused && e.code === 'not_allowed') await forgetApprovalKey();
      // A crash on the laptop says nothing about the order either.
      const lost = (e instanceof NetworkError && e.maybeSent) || (e instanceof Refused && e.code === 'failed') || e instanceof SyntaxError;
      if (!lost) throw e;
      return await findOut(order.id, lookAgain);
    }
  } finally {
    busy = false;
  }
}

async function findOut(id: string, waits: number[]): Promise<Decided> {
  let last: Order | null = null;
  for (const ms of waits) {
    await sleep(ms);
    last = await fetchOrder(id).catch(() => null);
    if (last && isAnswer(last.state)) return { outcome: last.state, reason: '', order: last };
  }
  // Still "waiting" at the last look: it never arrived. Should it yet, the
  // laptop places an order once however many requests ask for it.
  if (last?.state === 'waiting') return { outcome: 'waiting', reason: '', order: last };
  throw new Unsure();
}
