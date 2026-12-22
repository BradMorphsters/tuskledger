/**
 * Spending — root of the Spending tab. One month at a glance: what was
 * spent and how that compares, where it went, the budget, six months of
 * bars, top merchants and the latest transactions. Everything follows the
 * month at the top and comes from the local mirror.
 */
import { useState } from 'react';
import { View } from 'react-native';
import Card from '../components/Card';
import EmptyState from '../components/EmptyState';
import Screen from '../components/Screen';
import SectionHeader from '../components/SectionHeader';
import TransactionRow from '../components/TransactionRow';
import type { TransactionRow as Tx } from '../db/queries';
import { spendingMonth, transactionsPage, type SpendingMonth } from '../db/spendingQueries';
import { SpendingMore } from '../docs/MoreLinks';
import BudgetCard from '../spending/BudgetCard';
import CategoryCard from '../spending/CategoryCard';
import { NO_FILTERS } from '../spending/filters';
import MerchantList from '../spending/MerchantList';
import MonthBars from '../spending/MonthBars';
import { fullMonth, localToday, longMonth, monthOf } from '../spending/months';
import MonthSwitcher from '../spending/MonthSwitcher';
import { OverviewSkeleton } from '../spending/Skeletons';
import SummaryCard from '../spending/SummaryCard';
import TextButton from '../spending/TextButton';
import TransactionSheet from '../spending/TransactionSheet';
import { useLocalQuery } from '../spending/useLocalQuery';
import { useOpen } from '../spending/useOpen';
import { setSpendingMonth, useViewStore } from '../state/viewStore';
import { useSyncStore } from '../sync/manager';
import { layout, makeStyles } from '../theme';

const RECENT = 8;

export default function SpendingScreen() {
  const dataVersion = useSyncStore((s) => s.dataVersion);
  const unpaired = useSyncStore((s) => s.status === 'unpaired');
  const today = localToday();
  const current = monthOf(today);
  // null follows the calendar, so the 1st of a month needs no reset. Kept
  // in a store because locking unmounts this screen, and because Home's
  // links go back to the current month.
  const picked = useViewStore((s) => s.spendingMonth);
  const month = picked ?? current;
  const [selected, setSelected] = useState<Tx | null>(null);

  const { data, failed } = useLocalQuery(
    async () => {
      const [overview, recent] = await Promise.all([
        spendingMonth(month, today),
        transactionsPage({ ...NO_FILTERS, date: { kind: 'month', month } }, today, RECENT, 0),
      ]);
      return { overview, recent };
    },
    [month, today, dataVersion],
  );
  const changeMonth = (m: string) => setSpendingMonth(m === current ? null : m);

  let body;
  if (failed) {
    body = <EmptyState icon="⚠️" title="Couldn't read your transactions" message="Pull down to sync and try again." />;
  } else if (!data) {
    body = <OverviewSkeleton />;
  } else if (!data.overview) {
    body = (
      <EmptyState
        title={unpaired ? 'Not paired yet' : 'No transactions yet'}
        message={unpaired
          ? 'Pair this phone with your laptop to start syncing.'
          : 'Pull down to sync from your laptop.'}
      />
    );
  } else {
    body = (
      <Overview
        data={data.overview}
        recent={data.recent}
        today={today}
        onMonth={changeMonth}
        onSelect={setSelected}
      />
    );
  }

  return (
    <Screen title="Spending">
      {data && !data.overview ? null : (
        <MonthSwitcher
          month={month}
          first={data?.overview?.first ?? month}
          current={current}
          onChange={changeMonth}
        />
      )}
      {body}
      {data?.overview ? <SpendingMore /> : null}
      <TransactionSheet tx={selected} onClose={() => setSelected(null)} />
    </Screen>
  );
}

/**
 * Labels use data.month, the month that was read: the switcher can be a
 * moment ahead of it, and a figure must never sit under another's name.
 */
function Overview({ data, recent, today, onMonth, onSelect }: {
  data: SpendingMonth;
  recent: Tx[];
  today: string;
  onMonth(month: string): void;
  onSelect(tx: Tx): void;
}) {
  const open = useOpen();
  const styles = useStyles();
  const { month } = data;
  const current = monthOf(today);
  const openCategory = (category: string) => open.category(category, { month, flow: 'spending' });
  return (
    <>
      {data.count > 0 ? <SummaryCard data={data} today={today} /> : (
        <EmptyState
          icon="🗓️"
          title={`Nothing in ${longMonth(month)}`}
          message="No transactions on this phone for this month."
        />
      )}
      {data.categories.some((c) => c.amount > 0) ? (
        <>
          <SectionHeader label="Categories" />
          <CategoryCard data={data} today={today} onOpen={openCategory} />
        </>
      ) : null}
      {data.budget ? (
        <>
          <SectionHeader label="Budget" />
          <BudgetCard budget={data.budget} month={month} today={today} onOpen={openCategory} />
        </>
      ) : null}
      <SectionHeader label="Six months" />
      <Card>
        <MonthBars
          rows={data.monthly}
          months={data.window}
          first={data.first}
          current={current}
          selected={month}
          onSelect={onMonth}
        />
      </Card>
      {data.merchants.length > 0 ? (
        <>
          <SectionHeader label="Top merchants" />
          <MerchantList merchants={data.merchants} onOpen={(m) => open.merchant(m, { flow: 'spending' })} />
        </>
      ) : null}
      {recent.length > 0 ? (
        <>
          <SectionHeader
            label={month === current ? 'Recent transactions' : `Latest in ${longMonth(month)}`}
            right={
              <TextButton
                label="See all"
                spoken={`See all transactions in ${fullMonth(month)}`}
                onPress={() => open.transactions({ title: fullMonth(month), month })}
              />
            }
          />
          <Card padded={false}>
            {recent.map((tx, i) => (
              <View key={tx.id} style={[styles.row, i > 0 && styles.divider]}>
                <TransactionRow tx={tx} onPress={() => onSelect(tx)} />
              </View>
            ))}
          </Card>
        </>
      ) : null}
    </>
  );
}

const useStyles = makeStyles(({ colors }) => ({
  row: { paddingHorizontal: layout.cardPad },
  divider: { borderTopWidth: 1, borderTopColor: colors.borderSubtle },
}));
