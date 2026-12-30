/**
 * Where Home's cards lead. The returned object keeps its identity, so
 * memoised sections can take its functions as props.
 */
import { StackActions } from '@react-navigation/native';
import { useMemo } from 'react';
import { useAppNavigation } from '../navigation/types';
import { setSpendingMonth } from '../state/viewStore';

export interface HomeLinks {
  spending(): void;
  wealth(): void;
  transactions(): void;
  account(accountId: number): void;
  category(category: string): void;
  trading(): void;
}

export function useHomeLinks(): HomeLinks {
  const nav = useAppNavigation();
  return useMemo(() => {
    // A second tap during the transition would open the screen twice.
    const once = (go: () => void) => {
      if (nav.isFocused()) go();
    };
    // The tab may still have a page open from earlier. Close it, or a card
    // that says "Opens Spending" would land on some merchant.
    const tab = (name: 'SpendingTab' | 'WealthTab' | 'TradingTab') => {
      const tabs = nav.getParent();
      const stack = tabs?.getState().routes.find((r) => r.name === name)?.state;
      nav.navigate(name);
      if (stack?.key && (stack.index ?? 0) > 0) {
        tabs?.dispatch({ ...StackActions.popToTop(), target: stack.key });
      }
    };
    return {
      // Home is about this month, whatever was picked there before.
      spending: () => once(() => {
        setSpendingMonth(null);
        tab('SpendingTab');
      }),
      wealth: () => once(() => tab('WealthTab')),
      transactions: () => once(() => nav.push('Transactions')),
      account: (accountId) => once(() => nav.push('Transactions', { accountId })),
      category: (category) => once(() => nav.push('Category', { category })),
      trading: () => once(() => tab('TradingTab')),
    };
  }, [nav]);
}
