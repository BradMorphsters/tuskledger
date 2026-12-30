/**
 * Five tabs, one JS stack each. Rendered by App.tsx inside the LockGate
 * and NavigationContainer. Route params are documented in ./types.ts.
 *
 * JS stack, not native-stack, because App.tsx turns native screens off.
 */
import { createBottomTabNavigator } from '@react-navigation/bottom-tabs';
import { createStackNavigator, type StackNavigationOptions } from '@react-navigation/stack';
import { createContext, useContext, type ComponentType } from 'react';
import { StyleSheet } from 'react-native';
import TabIcon, { type TabIconName } from '../components/TabIcon';
import { haptic } from '../haptics';
import AgentTradingScreen from '../screens/AgentTradingScreen';
import AskScreen from '../screens/AskScreen';
import CashFlowScreen from '../screens/CashFlowScreen';
import CategoryScreen from '../screens/CategoryScreen';
import GoalsScreen from '../screens/GoalsScreen';
import HoldingScreen from '../screens/HoldingScreen';
import HomeScreen from '../screens/HomeScreen';
import InvestmentsScreen from '../screens/InvestmentsScreen';
import LoanScreen from '../screens/LoanScreen';
import LoansScreen from '../screens/LoansScreen';
import MerchantScreen from '../screens/MerchantScreen';
import PaychecksScreen from '../screens/PaychecksScreen';
import PerformanceScreen from '../screens/PerformanceScreen';
import RecurringScreen from '../screens/RecurringScreen';
import ResearchScreen from '../screens/ResearchScreen';
import RetirementScreen from '../screens/RetirementScreen';
import SettingsScreen from '../screens/SettingsScreen';
import SpendingScreen from '../screens/SpendingScreen';
import TaxWatchScreen from '../screens/TaxWatchScreen';
import TransactionsScreen from '../screens/TransactionsScreen';
import WealthScreen from '../screens/WealthScreen';
import { useTheme } from '../theme';
import { summaryLine } from '../trading/logic';
import { useTradingStore, waitingNow } from '../trading/store';
import type {
  AskStackParamList,
  HomeStackParamList,
  RootTabParamList,
  SharedStackParamList,
  SpendingStackParamList,
  TradingStackParamList,
  WealthStackParamList,
} from './types';

const Tab = createBottomTabNavigator<RootTabParamList>();
const HomeStack = createStackNavigator<HomeStackParamList>();
const SpendingStack = createStackNavigator<SpendingStackParamList>();
const WealthStack = createStackNavigator<WealthStackParamList>();
const TradingStack = createStackNavigator<TradingStackParamList>();
const AskStack = createStackNavigator<AskStackParamList>();

const UnpairedContext = createContext<() => void>(() => {});

function SettingsRoute() {
  return <SettingsScreen onUnpaired={useContext(UnpairedContext)} />;
}

const SHARED_ROUTES: { name: keyof SharedStackParamList; component: ComponentType }[] = [
  { name: 'Transactions', component: TransactionsScreen },
  { name: 'Category', component: CategoryScreen },
  { name: 'Merchant', component: MerchantScreen },
  { name: 'Holding', component: HoldingScreen },
  { name: 'Settings', component: SettingsRoute },
  { name: 'Recurring', component: RecurringScreen },
  { name: 'CashFlow', component: CashFlowScreen },
  { name: 'Paychecks', component: PaychecksScreen },
  { name: 'Loans', component: LoansScreen },
  { name: 'Loan', component: LoanScreen },
  { name: 'Goals', component: GoalsScreen },
  { name: 'Retirement', component: RetirementScreen },
  { name: 'Performance', component: PerformanceScreen },
  { name: 'TaxWatch', component: TaxWatchScreen },
  { name: 'Research', component: ResearchScreen },
];

/**
 * `detachInactiveScreens: false` is REQUIRED while App.tsx calls
 * enableScreens(false). The stack passes this prop (default true on iOS)
 * straight to react-native-screens as `enabled`, which overrides the
 * global switch and would mount the native screens it is there to avoid.
 * The tab navigator checks the global switch itself, so it needs nothing.
 */
const STACK_PROPS: { detachInactiveScreens: false; screenOptions: StackNavigationOptions } = {
  detachInactiveScreens: false,
  screenOptions: {
    headerShown: false, // components/Screen draws it
    gestureEnabled: true, // edge swipe back; the stack ignores it on the root
  },
};

function HomeTab() {
  return (
    <HomeStack.Navigator {...STACK_PROPS}>
      <HomeStack.Screen name="Home" component={HomeScreen} />
      {SHARED_ROUTES.map((r) => <HomeStack.Screen key={r.name} {...r} />)}
    </HomeStack.Navigator>
  );
}

function SpendingTab() {
  return (
    <SpendingStack.Navigator {...STACK_PROPS}>
      <SpendingStack.Screen name="Spending" component={SpendingScreen} />
      {SHARED_ROUTES.map((r) => <SpendingStack.Screen key={r.name} {...r} />)}
    </SpendingStack.Navigator>
  );
}

function WealthTab() {
  return (
    <WealthStack.Navigator {...STACK_PROPS}>
      <WealthStack.Screen name="Wealth" component={WealthScreen} />
      <WealthStack.Screen name="Investments" component={InvestmentsScreen} />
      {SHARED_ROUTES.map((r) => <WealthStack.Screen key={r.name} {...r} />)}
    </WealthStack.Navigator>
  );
}

function TradingTab() {
  return (
    <TradingStack.Navigator {...STACK_PROPS}>
      <TradingStack.Screen name="AgentTrading" component={AgentTradingScreen} />
      {SHARED_ROUTES.map((r) => <TradingStack.Screen key={r.name} {...r} />)}
    </TradingStack.Navigator>
  );
}

function AskTab() {
  return (
    <AskStack.Navigator {...STACK_PROPS}>
      <AskStack.Screen name="Ask" component={AskScreen} />
      {SHARED_ROUTES.map((r) => <AskStack.Screen key={r.name} {...r} />)}
    </AskStack.Navigator>
  );
}

function tabOptions(label: string, icon: TabIconName) {
  return {
    title: label,
    tabBarIcon: ({ color }: { color: string }) => <TabIcon name={icon} color={color} size={22} />,
  };
}

export default function RootNavigator({ onUnpaired }: { onUnpaired: () => void }) {
  const { colors } = useTheme();
  const orders = useTradingStore((s) => waitingNow(s).length);
  return (
    <UnpairedContext.Provider value={onUnpaired}>
      <Tab.Navigator
        screenListeners={({ navigation }) => ({
          tabPress: () => {
            if (!navigation.isFocused()) haptic.selection();
          },
        })}
        screenOptions={{
          headerShown: false,
          // No height or bottom padding: the bar adds the home-indicator inset.
          tabBarStyle: {
            backgroundColor: colors.surface,
            borderTopColor: colors.border,
            borderTopWidth: StyleSheet.hairlineWidth,
            elevation: 0,
          },
          tabBarActiveTintColor: colors.accent,
          tabBarInactiveTintColor: colors.textFaint,
          tabBarLabelStyle: { fontSize: 11, fontWeight: '600' },
        }}>
        <Tab.Screen name="HomeTab" component={HomeTab} options={tabOptions('Home', 'home')} />
        <Tab.Screen name="SpendingTab" component={SpendingTab} options={tabOptions('Spending', 'spending')} />
        <Tab.Screen name="WealthTab" component={WealthTab} options={tabOptions('Wealth', 'wealth')} />
        <Tab.Screen
          name="TradingTab"
          component={TradingTab}
          options={{
            ...tabOptions('Trading', 'trading'),
            tabBarBadge: orders || undefined,
            tabBarBadgeStyle: { backgroundColor: colors.expense },
            tabBarAccessibilityLabel: `Trading. ${summaryLine(orders)}`,
          }}
        />
        <Tab.Screen name="AskTab" component={AskTab} options={tabOptions('Ask', 'ask')} />
      </Tab.Navigator>
    </UnpairedContext.Provider>
  );
}
