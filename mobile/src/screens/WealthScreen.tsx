/**
 * Wealth — root of the Wealth tab: net worth over time, assets against
 * liabilities, every account, the investments summary, and debt. The
 * sections live in src/wealth/.
 */
import { useCallback } from 'react';
import Screen from '../components/Screen';
import { wealthOverview } from '../db/wealthQueries';
import { WealthMore } from '../docs/MoreLinks';
import { useWealthNavigation } from '../navigation/types';
import AccountGroups from '../wealth/AccountGroups';
import BalanceBar from '../wealth/BalanceBar';
import DebtCard from '../wealth/DebtCard';
import InvestmentsCard from '../wealth/InvestmentsCard';
import NetWorthHero from '../wealth/NetWorthHero';
import NothingYet from '../wealth/NothingYet';
import { WealthSkeleton } from '../wealth/Skeletons';
import { useMirror } from '../wealth/useMirror';

export default function WealthScreen() {
  const { data, failed } = useMirror(wealthOverview);
  const navigation = useWealthNavigation();

  // isFocused: a second tap during the slide would push the screen twice.
  const openAccount = useCallback(
    (accountId: number, title: string) => {
      if (navigation.isFocused()) navigation.push('Transactions', { accountId, title });
    },
    [navigation],
  );
  const openHolding = useCallback(
    (holdingId: number) => {
      if (navigation.isFocused()) navigation.push('Holding', { holdingId });
    },
    [navigation],
  );
  const openAll = useCallback(() => {
    if (navigation.isFocused()) navigation.push('Investments');
  }, [navigation]);

  return (
    <Screen title="Wealth">
      {failed ? (
        <NothingYet what="accounts" failed />
      ) : !data ? (
        <WealthSkeleton />
      ) : data.groups.length === 0 ? (
        <NothingYet what="accounts" />
      ) : (
        <>
          <NetWorthHero net={data.net} history={data.history} />
          <BalanceBar assets={data.net.assets} liabilities={data.net.liabilities} />
          <AccountGroups
            groups={data.groups}
            institutions={data.institutions}
            onOpen={openAccount}
          />
          <InvestmentsCard
            portfolio={data.portfolio}
            onOpenAll={openAll}
            onOpenHolding={openHolding}
          />
          <DebtCard groups={data.groups} />
          <WealthMore />
        </>
      )}
    </Screen>
  );
}
