/**
 * Route names, params and typed hooks. Owned by the navigation shell.
 *
 * Five tabs, each its own stack (RootNavigator.tsx). The shared routes
 * are registered in EVERY stack, so a push stays in the current tab and
 * back returns to where the user was.
 *
 *   const nav = useAppNavigation();
 *   nav.push('Transactions');                       // everything
 *   nav.push('Transactions', { accountId: 12 });    // one account + its header
 *   nav.push('Transactions', { category: 'Groceries', title: 'Groceries' });
 *   nav.push('Category', { category: 'Groceries' });
 *   nav.push('Merchant', { merchant: tx.effective_name });
 *   nav.push('Holding', { holdingId: h.id });
 *   nav.push('Settings');
 *   nav.push('Loan', { loanId: loan.id });          // the laptop's documents
 *
 * Use push, not navigate: navigate to the route you are already on only
 * swaps its params, and TransactionsScreen reads its params once, on mount.
 *
 *   const { category } = useAppRoute<'Category'>().params;   // in the target
 *   nav.navigate('WealthTab');                      // switch tab on purpose
 *   useWealthNavigation().push('Investments');      // Wealth stack only
 *
 * Close a Modal (TransactionDetailSheet) before pushing, otherwise the
 * new screen opens underneath it.
 *
 * Params must stay plain serialisable values: they are kept, in memory
 * only, while the app is locked (see navState in App.tsx).
 *
 * `month` and `flow` are optional everywhere; screens read them through
 * spending/routes.ts, which ignores anything malformed.
 */
import type { BottomTabNavigationProp } from '@react-navigation/bottom-tabs';
import {
  useNavigation,
  useRoute,
  type CompositeNavigationProp,
  type NavigatorScreenParams,
  type RouteProp,
} from '@react-navigation/native';
import type { StackNavigationProp } from '@react-navigation/stack';
import type { Flow } from '../spending/sql';

// Type aliases, not interfaces: React Navigation needs the implicit index
// signature that only aliases have.

/** Starting filters for the list; the user can change them from there. */
export type TransactionsParams = {
  accountId?: number;
  /** Effective category, as in TransactionRow.effective_category. */
  category?: string;
  /** Resolved merchant, as in TransactionRow.effective_name. */
  merchant?: string;
  /** Header title while these filters are in place. */
  title?: string;
  /** 'YYYY-MM': start on that month instead of all time. */
  month?: string;
};

export type SharedStackParamList = {
  Transactions: TransactionsParams | undefined;
  /** Opens on `month` ('YYYY-MM', default this one) and on `flow`. */
  Category: { category: string; month?: string; flow?: Flow };
  Merchant: { merchant: string; flow?: Flow };
  /** holdings.id in the mirror, i.e. HoldingRow.id. */
  Holding: { holdingId: number };
  Settings: undefined;
  // Laptop-computed documents (src/docs). Their rows are in docs/MoreLinks.
  Recurring: undefined;
  CashFlow: undefined;
  Paychecks: undefined;
  Loans: undefined;
  /** Loan.id in the loans document: 'acct-12' or 'liab-3'. */
  Loan: { loanId: string };
  Goals: undefined;
  Retirement: undefined;
  Performance: undefined;
  TaxWatch: undefined;
  Research: undefined;
};

export type HomeStackParamList = SharedStackParamList & { Home: undefined };
export type SpendingStackParamList = SharedStackParamList & { Spending: undefined };
export type WealthStackParamList = SharedStackParamList & {
  Wealth: undefined;
  Investments: undefined;
};
/** The bot's orders, and approving them. Live from the laptop, never stored. */
export type TradingStackParamList = SharedStackParamList & { AgentTrading: undefined };
export type AskStackParamList = SharedStackParamList & { Ask: undefined };

// Tabs are named apart from their first screen; React Navigation warns
// when a screen and a navigator inside it share a name.
export type RootTabParamList = {
  HomeTab: NavigatorScreenParams<HomeStackParamList> | undefined;
  SpendingTab: NavigatorScreenParams<SpendingStackParamList> | undefined;
  WealthTab: NavigatorScreenParams<WealthStackParamList> | undefined;
  TradingTab: NavigatorScreenParams<TradingStackParamList> | undefined;
  AskTab: NavigatorScreenParams<AskStackParamList> | undefined;
};

type TabNavigation = BottomTabNavigationProp<RootTabParamList>;

export type AppNavigation = CompositeNavigationProp<
  StackNavigationProp<SharedStackParamList>,
  TabNavigation
>;

export type WealthNavigation = CompositeNavigationProp<
  StackNavigationProp<WealthStackParamList>,
  TabNavigation
>;

/** Works in any screen of any tab. */
export function useAppNavigation(): AppNavigation {
  return useNavigation<AppNavigation>();
}

/** Only for screens that live in the Wealth stack alone. */
export function useWealthNavigation(): WealthNavigation {
  return useNavigation<WealthNavigation>();
}

/** Typed params of a shared route, inside the screen that renders it. */
export function useAppRoute<N extends keyof SharedStackParamList>(): RouteProp<
  SharedStackParamList,
  N
> {
  return useRoute<RouteProp<SharedStackParamList, N>>();
}
