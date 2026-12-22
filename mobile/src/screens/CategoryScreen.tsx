/**
 * Category — one category, pushed with { category } (and optionally the
 * month and kind of money, see spending/routes.ts). The month's total
 * against the usual, a year of bars that also pick the month, the budget
 * line, top merchants, and that month's transactions.
 */
import { useMemo, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import Card from '../components/Card';
import EmptyState from '../components/EmptyState';
import MoneyText from '../components/MoneyText';
import Screen from '../components/Screen';
import SectionHeader from '../components/SectionHeader';
import type { TransactionRow as Tx } from '../db/queries';
import { categoryMonth, type CategoryMonth } from '../db/spendingQueries';
import { useAppRoute } from '../navigation/types';
import { BudgetMeter } from '../spending/BudgetCard';
import CategoryBadge from '../spending/CategoryBadge';
import DeltaChip from '../spending/DeltaChip';
import { NO_FILTERS } from '../spending/filters';
import MerchantList from '../spending/MerchantList';
import MonthBars from '../spending/MonthBars';
import { compareMonth, comparedPeriod, localToday, longMonth, monthOf } from '../spending/months';
import MonthSwitcher from '../spending/MonthSwitcher';
import { routeExtras } from '../spending/routes';
import { DetailSkeleton } from '../spending/Skeletons';
import type { Flow } from '../spending/sql';
import TransactionList from '../spending/TransactionList';
import TransactionSheet from '../spending/TransactionSheet';
import { useLocalQuery } from '../spending/useLocalQuery';
import { useOpen } from '../spending/useOpen';
import { usePagedTransactions } from '../spending/usePagedTransactions';
import { useSyncStore } from '../sync/manager';
import { layout, space, useTheme } from '../theme';

const VERB: Record<Flow, string> = { spending: 'Spent', income: 'Received', transfers: 'Moved' };
const NOUN: Record<Flow, string> = { spending: 'purchase', income: 'deposit', transfers: 'transfer' };

export default function CategoryScreen() {
  const { params } = useAppRoute<'Category'>();
  const { category } = params;
  const extras = routeExtras(params);
  const dataVersion = useSyncStore((s) => s.dataVersion);
  const today = localToday();
  const current = monthOf(today);
  const [picked, setPicked] = useState(extras.month);
  const month = picked && picked < current ? picked : current;
  const [selected, setSelected] = useState<Tx | null>(null);

  const page = useLocalQuery(
    () => categoryMonth(category, month, today, extras.flow),
    [category, month, today, extras.flow, dataVersion],
  );
  const { data } = page;

  // Only the rows behind the figure above them, so the two add up.
  const flow = data?.flow ?? extras.flow ?? 'spending';
  const filters = useMemo(
    () => ({ ...NO_FILTERS, categories: [category], type: flow, date: { kind: 'month' as const, month } }),
    [category, flow, month],
  );
  const list = usePagedTransactions(filters, today);
  const failed = page.failed || list.failed;

  return (
    <Screen title={category} scroll={false}>
      <TransactionList
        sections={list.sections}
        loading={!list.summary && !failed}
        onEndReached={list.loadMore}
        onSelect={setSelected}
        header={data
          ? <Header category={category} month={month} today={today} data={data} onMonth={setPicked} />
          : data === undefined && !failed ? <DetailSkeleton /> : null}
        empty={failed
          ? <EmptyState icon="⚠️" title="Couldn't read this category" message="Pull down to sync and try again." />
          : <EmptyState icon="🗓️" title={`Nothing in ${longMonth(month)}`} message={`No ${NOUN[flow]}s in this category that month.`} />}
      />
      <TransactionSheet tx={selected} onClose={() => setSelected(null)} hide="category" />
    </Screen>
  );
}

function Header({ category, month, today, data, onMonth }: {
  category: string;
  month: string;
  today: string;
  data: CategoryMonth;
  onMonth(month: string): void;
}) {
  const open = useOpen();
  const { type } = useTheme();
  const current = monthOf(today);
  const { flow } = data;
  // The month that was read, so figures and labels always agree.
  const shown = data.month;
  const c = compareMonth(data.monthly, shown, today, data.first, 12);
  return (
    <View style={styles.header}>
      <MonthSwitcher month={month} first={data.first} current={current} onChange={onMonth} />
      <Card>
        <View style={styles.hero}>
          <CategoryBadge category={category} size={48} />
          <View style={styles.amount}>
            <Text style={type.small}>
              {VERB[flow]} {shown === current ? 'this month' : `in ${longMonth(shown)}`}
            </Text>
            <MoneyText value={data.amount} size="hero" whole />
          </View>
        </View>
        {c.average || c.previous ? (
          <View style={styles.chips}>
            {c.average ? (
              <DeltaChip
                flow={flow}
                delta={c.average.delta}
                versus={`${c.average.months}-month average${c.partial ? ` by day ${c.day}` : ''}`}
              />
            ) : null}
            {c.previous ? (
              <DeltaChip flow={flow} delta={c.previous.delta} versus={comparedPeriod(c.previous.month, c)} />
            ) : null}
          </View>
        ) : null}
      </Card>
      <SectionHeader label="Twelve months" />
      <Card>
        <MonthBars
          rows={data.monthly}
          months={data.window}
          first={data.first}
          current={current}
          selected={shown}
          onSelect={onMonth}
          flow={flow}
        />
      </Card>
      {data.budget ? (
        <>
          <SectionHeader label="Budget" />
          <Card>
            <BudgetMeter label={longMonth(shown)} spent={data.budget.spent} limit={data.budget.limit} />
          </Card>
        </>
      ) : null}
      {data.merchants.length > 0 ? (
        <>
          <SectionHeader label={flow === 'income' ? 'Top sources' : 'Top merchants'} />
          <MerchantList
            merchants={data.merchants}
            noun={NOUN[flow]}
            onOpen={(merchant) => open.merchant(merchant, { flow })}
          />
        </>
      ) : null}
      <SectionHeader label={`Transactions in ${longMonth(shown)}`} />
    </View>
  );
}

const styles = StyleSheet.create({
  header: { paddingHorizontal: layout.screenPad, paddingTop: space(2) },
  hero: { flexDirection: 'row', alignItems: 'center' },
  amount: { flex: 1, minWidth: 0 },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: space(2), marginTop: space(3) },
});
