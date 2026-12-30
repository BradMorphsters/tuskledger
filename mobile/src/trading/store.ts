/**
 * The bot's orders as last seen, in memory only: an order from an earlier
 * session is worth nothing, and approving needs the laptop anyway.
 */
import { create } from 'zustand';
import { loadApprovalKey } from './key';
import { fetchPositions, fetchTrading, Refused } from './api';
import { secondsLeft } from './logic';
import type { Order, Positions, TradingOverview } from './types';

export type TradingStatus = 'loading' | 'ready' | 'offline' | 'demo' | 'old_laptop' | 'error';

interface State {
  status: TradingStatus;
  data: TradingOverview | null;
  /** Date.now() when `data` arrived. */
  fetchedAt: number;
  /** The laptop allows this phone AND the key is here. */
  canApprove: boolean;
  positions: Positions | null;
}

const EMPTY: State = { status: 'loading', data: null, fetchedAt: 0, canApprove: false, positions: null };
export const useTradingStore = create<State>(() => EMPTY);

let inFlight: Promise<void> | null = null;
let generation = 0;

/** Never throws. Overlapping calls share one request. */
export function refreshTrading(): Promise<void> {
  if (inFlight) return inFlight;
  const run = load(generation).finally(() => {
    if (inFlight === run) inFlight = null;
  });
  inFlight = run;
  return run;
}

async function load(mine: number): Promise<void> {
  let next: Partial<State>;
  try {
    const [data, key] = await Promise.all([fetchTrading(), loadApprovalKey().catch(() => null)]);
    next = { status: 'ready', data, fetchedAt: Date.now(), canApprove: data.can_approve && key != null };
  } catch (e) {
    const code = e instanceof Refused ? e.code : 'offline';
    next = code === 'demo'
      ? { ...EMPTY, status: 'demo' }
      : { status: code === 'offline' || code === 'old_laptop' ? code : 'error' };
  }
  if (mine === generation) useTradingStore.setState(next);
}

export async function refreshPositions(): Promise<void> {
  const mine = generation;
  const positions = await fetchPositions().catch(() => null);
  if (positions && mine === generation) useTradingStore.setState({ positions });
}

/** Unpaired, or switched to or from demo mode. */
export function clearTrading(): void {
  generation++;
  inFlight = null;
  useTradingStore.setState(EMPTY, true);
}

/** Orders that could still be approved, going by the last answer. */
export function waitingNow(s: Pick<State, 'data' | 'fetchedAt'>, now = Date.now()): Order[] {
  return (s.data?.waiting ?? []).filter((o) => secondsLeft(o, s.fetchedAt, now) > 0);
}
