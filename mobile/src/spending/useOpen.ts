/**
 * Pushes for the Spending screens. A second tap while the first push is
 * still sliding in is ignored, or the page would open twice.
 */
import { useMemo } from 'react';
import { useAppNavigation, type TransactionsParams } from '../navigation/types';
import { withExtras, type RouteExtras } from './routes';

export interface Open {
  category(category: string, extras?: RouteExtras): void;
  merchant(merchant: string, extras?: Pick<RouteExtras, 'flow'>): void;
  transactions(params: TransactionsParams): void;
}

export function useOpen(): Open {
  const nav = useAppNavigation();
  return useMemo(() => {
    const once = (push: () => void) => {
      if (nav.isFocused()) push();
    };
    return {
      category: (category, extras = {}) => once(() => nav.push('Category', withExtras({ category }, extras))),
      merchant: (merchant, extras = {}) => once(() => nav.push('Merchant', withExtras({ merchant }, extras))),
      transactions: (params) => once(() => nav.push('Transactions', params)),
    };
  }, [nav]);
}
