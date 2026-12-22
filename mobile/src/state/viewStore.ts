/**
 * What the user had picked on a screen, in memory only, so it survives the
 * lock: locking unmounts the navigator, and App.tsx brings back the same
 * routes, under the same keys, but not the state inside their screens.
 */
import { create } from 'zustand';
import type { TxnFilters } from '../spending/filters';

export interface TransactionsView {
  /** null = still the filters the route was opened with. */
  filters: TxnFilters | null;
  searchText: string;
}

interface ViewState {
  /** 'YYYY-MM' picked on the Spending tab; null follows the calendar. */
  spendingMonth: string | null;
  /** By route key: two open Transactions screens don't share filters. */
  transactions: Record<string, TransactionsView>;
}

export const useViewStore = create<ViewState>(() => ({ spendingMonth: null, transactions: {} }));

export const setSpendingMonth = (spendingMonth: string | null) => useViewStore.setState({ spendingMonth });

export function rememberTransactions(routeKey: string, view: TransactionsView): void {
  useViewStore.setState((s) => ({ transactions: { ...s.transactions, [routeKey]: view } }));
}

export interface NavLike {
  routes: readonly { key?: string; state?: unknown }[];
}

function routeKeys(state: NavLike | undefined, into = new Set<string>()): Set<string> {
  for (const r of state?.routes ?? []) {
    if (r.key) into.add(r.key);
    if (r.state) routeKeys(r.state as NavLike, into);
  }
  return into;
}

/** Drop what belongs to routes that are gone from the navigation state. */
export function forgetClosedRoutes(state: NavLike | undefined): void {
  const { transactions } = useViewStore.getState();
  const open = routeKeys(state);
  const kept = Object.entries(transactions).filter(([key]) => open.has(key));
  if (kept.length < Object.keys(transactions).length) {
    useViewStore.setState({ transactions: Object.fromEntries(kept) });
  }
}

export function forgetViews(): void {
  useViewStore.setState({ spendingMonth: null, transactions: {} });
}
