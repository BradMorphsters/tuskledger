/**
 * Home — open the app and know where things stand.
 *
 * A feed in order of importance: net worth, what needs a look, this
 * month, the laptop's weekly digest, bills, budgets, spending pace, recent
 * activity, and last the safe-to-spend estimate. Each section lives in
 * src/home/ and hides itself when it has nothing to say.
 *
 * Everything comes from the local mirror in one read (useHomeData), so
 * the feed works offline and updates as a whole. The sections are
 * memoised: scrubbing the hero or opening a sheet re-renders none of them.
 */
import { memo, useCallback, useState } from 'react';
import Animated, { FadeIn } from 'react-native-reanimated';
import { SettingsButton } from '../components/HeaderButton';
import SafeToSpendCard from '../components/SafeToSpendCard';
import Screen from '../components/Screen';
import WeeklyDigestCard from '../components/WeeklyDigestCard';
import { transactionById } from '../db/homeQueries';
import type { TransactionRow as Tx } from '../db/queries';
import { isoDay, type AttentionTarget } from '../home/attention';
import BillsCard from '../home/BillsCard';
import BudgetsCard from '../home/BudgetsCard';
import FirstRun from '../home/FirstRun';
import HomeScroll from '../home/HomeScroll';
import HomeSkeleton from '../home/HomeSkeleton';
import MonthCard from '../home/MonthCard';
import NeedsAttention from '../home/NeedsAttention';
import NetWorthHero from '../home/NetWorthHero';
import PaceCard from '../home/PaceCard';
import RecentActivity from '../home/RecentActivity';
import { useHomeData } from '../home/useHomeData';
import { useHomeLinks } from '../home/useHomeLinks';
import { useInsightsStore } from '../insights/store';
import TransactionSheet from '../spending/TransactionSheet';
import { motion } from '../theme';

const Digest = memo(WeeklyDigestCard);
const SafeToSpend = memo(SafeToSpendCard);

export default function HomeScreen() {
  const { data, failed } = useHomeData();
  const insights = useInsightsStore((s) => s.insights);
  const links = useHomeLinks();
  const [tx, setTx] = useState<Tx | null>(null);

  const openAttention = useCallback(
    (target: AttentionTarget) => {
      switch (target.to) {
        case 'account':
          return links.account(target.accountId);
        case 'category':
          return links.category(target.category);
        case 'spending':
          return links.spending();
        case 'wealth':
          return links.wealth();
        case 'trading':
          return links.trading();
        case 'transaction':
          transactionById(target.id).then(setTx, () => {});
      }
    },
    [links],
  );

  let feed;
  if (!data) {
    feed = failed ? <FirstRun failed /> : <HomeSkeleton />;
  } else if (data.empty) {
    feed = <FirstRun failed={false} />;
  } else {
    feed = (
      <Animated.View entering={FadeIn.duration(motion.base)}>
        {data.net != null && (
          <NetWorthHero net={data.net} history={data.history} now={data.now} onOpen={links.wealth} />
        )}
        <NeedsAttention data={data} onOpen={openAttention} />
        <MonthCard month={data.month} now={data.now} onOpen={links.spending} />
        {insights?.weekly_digest && <Digest digest={insights.weekly_digest} today={isoDay(data.now)} />}
        <BillsCard bills={data.bills} onOpen={links.account} />
        <BudgetsCard budget={data.budget} now={data.now} onOpen={links.spending} />
        <PaceCard pace={data.pace} onOpen={links.spending} />
        <RecentActivity recent={data.recent} onOpen={setTx} onSeeAll={links.transactions} />
        {insights?.safe_to_spend && (
          <SafeToSpend data={insights.safe_to_spend} today={isoDay(data.now)} generatedAt={insights.generated_at} />
        )}
      </Animated.View>
    );
  }

  return (
    <Screen kicker="Tusk Ledger" title="Overview" actions={<SettingsButton />} scroll={false}>
      <HomeScroll>{feed}</HomeScroll>
      <TransactionSheet tx={tx} onClose={() => setTx(null)} />
    </Screen>
  );
}
