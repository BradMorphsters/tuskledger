/**
 * Merchant — one merchant, pushed with { merchant } (and optionally the
 * kind of money, see spending/routes.ts). Totals, how often and how much,
 * a hint when the pattern is clearly a recurring charge, a year of bars,
 * and every transaction. A merchant is an exact `effective_name`, the way
 * every other query groups them.
 */
import { useMemo, useState } from 'react';
import { Text, View } from 'react-native';
import { plainCurrency } from '../charts';
import Card from '../components/Card';
import EmptyState from '../components/EmptyState';
import MaskedText from '../components/MaskedText';
import MoneyText from '../components/MoneyText';
import Screen from '../components/Screen';
import SectionHeader from '../components/SectionHeader';
import type { TransactionRow as Tx } from '../db/queries';
import { merchantOverview, type MerchantOverview } from '../db/spendingQueries';
import { monthYear } from '../format/dates';
import { useAppRoute } from '../navigation/types';
import CategoryBadge from '../spending/CategoryBadge';
import { NO_FILTERS } from '../spending/filters';
import MonthBars from '../spending/MonthBars';
import { fullMonth, localToday, monthOf } from '../spending/months';
import { detectRecurring, intervalLabel, typicalInterval } from '../spending/recurring';
import { routeExtras } from '../spending/routes';
import { DetailSkeleton } from '../spending/Skeletons';
import type { Flow } from '../spending/sql';
import TextButton from '../spending/TextButton';
import TransactionList from '../spending/TransactionList';
import TransactionSheet from '../spending/TransactionSheet';
import { useLocalQuery } from '../spending/useLocalQuery';
import { useOpen } from '../spending/useOpen';
import { usePagedTransactions } from '../spending/usePagedTransactions';
import { useSyncStore } from '../sync/manager';
import { formatCurrency, layout, makeStyles, radius, space, useTheme } from '../theme';

const WORDS: Record<Flow, { total: string; each: string; visit: string }> = {
  spending: { total: 'Spent', each: 'Average charge', visit: 'visit' },
  income: { total: 'Received', each: 'Average deposit', visit: 'deposit' },
  transfers: { total: 'Moved', each: 'Average transfer', visit: 'transfer' },
};

export default function MerchantScreen() {
  const { params } = useAppRoute<'Merchant'>();
  const { merchant } = params;
  const { flow } = routeExtras(params);
  const dataVersion = useSyncStore((s) => s.dataVersion);
  const today = localToday();
  const [selected, setSelected] = useState<Tx | null>(null);

  const page = useLocalQuery(
    () => merchantOverview(merchant, today, flow),
    [merchant, today, flow, dataVersion],
  );
  const { data } = page;
  const filters = useMemo(() => ({ ...NO_FILTERS, merchant }), [merchant]);
  const list = usePagedTransactions(filters, today);
  const failed = page.failed || list.failed;

  return (
    <Screen title={merchant} scroll={false}>
      <TransactionList
        sections={list.sections}
        loading={!list.summary && !failed}
        onEndReached={list.loadMore}
        onSelect={setSelected}
        header={data
          ? <Header merchant={merchant} data={data} today={today} />
          : data === undefined && !failed ? <DetailSkeleton /> : null}
        empty={failed
          ? <EmptyState icon="⚠️" title="Couldn't read this merchant" message="Pull down to sync and try again." />
          : <EmptyState title="No transactions" message="Nothing from this merchant on this phone." />}
      />
      <TransactionSheet tx={selected} onClose={() => setSelected(null)} hide="merchant" />
    </Screen>
  );
}

function Header({ merchant, data, today }: { merchant: string; data: MerchantOverview; today: string }) {
  const open = useOpen();
  const { type } = useTheme();
  const styles = useStyles();
  const { flow, category } = data;
  const words = WORDS[flow];
  const current = monthOf(today);
  const [bar, setBar] = useState(current);
  const barAmount = data.monthly.find((m) => m.month === bar)?.amount ?? 0;
  const recurring = flow === 'transfers' ? null : detectRecurring(data.charges, today);
  const interval = typicalInterval(data.charges);

  return (
    <View style={styles.header}>
      <View style={styles.who}>
        <CategoryBadge category={category} size={48} />
        <View style={styles.name}>
          <Text style={type.h1} numberOfLines={2}>{merchant}</Text>
          {category ? (
            <View style={styles.category}>
              <TextButton
                label={`${category} ›`}
                spoken={`Open category ${category}`}
                onPress={() => open.category(category, { flow })}
              />
            </View>
          ) : null}
        </View>
      </View>

      <Card>
        <Text style={type.small}>{words.total} in the last 12 months</Text>
        <MoneyText value={data.yearTotal} size="hero" whole />
        <View style={styles.stats}>
          <Stat label="This month" value={data.monthTotal} />
          <Stat label="All time" value={data.total} />
          <Stat label={words.each} value={data.count ? data.total / data.count : null} />
        </View>
        <Text style={[type.small, styles.line]}>
          {`${data.yearCount} ${words.visit}${data.yearCount === 1 ? '' : 's'} in the last 12 months`}
          {data.firstDate ? `, ${data.count} since ${monthYear(data.firstDate)}` : ''}
          {interval == null ? '' : `. Typically ${intervalLabel(interval)}.`}
        </Text>
        {recurring ? (
          <View style={styles.hint}>
            <MaskedText style={styles.hintText}>
              Looks recurring: about {formatCurrency(recurring.amount)} {recurring.label}
            </MaskedText>
          </View>
        ) : null}
        {flow === 'transfers' ? (
          <Text style={[type.small, styles.line]}>
            These are transfers, so they count as neither spending nor income.
          </Text>
        ) : null}
      </Card>

      <SectionHeader label="Twelve months" />
      <Card>
        <MaskedText style={[type.small, styles.barValue]}>
          {fullMonth(bar)}: {plainCurrency(barAmount)}
        </MaskedText>
        <MonthBars
          rows={data.monthly}
          months={data.window}
          first={data.first}
          current={current}
          selected={bar}
          onSelect={setBar}
          flow={flow}
          height={130}
        />
      </Card>
      <SectionHeader label="All transactions" />
    </View>
  );
}

function Stat({ label, value }: { label: string; value: number | null }) {
  const { type } = useTheme();
  const styles = useStyles();
  return (
    <View style={styles.stat}>
      <Text style={type.small}>{label}</Text>
      <MoneyText value={value} size="title" />
    </View>
  );
}

const useStyles = makeStyles(({ colors }) => ({
  header: { paddingHorizontal: layout.screenPad, paddingTop: space(2) },
  who: { flexDirection: 'row', alignItems: 'center', marginBottom: space(4) },
  name: { flex: 1, minWidth: 0 },
  category: { alignSelf: 'flex-start', marginTop: space(1) },
  stats: {
    flexDirection: 'row',
    flexWrap: 'wrap', // three figures side by side don't fit at large type
    gap: space(3),
    marginTop: space(4),
    paddingTop: space(3),
    borderTopWidth: 1,
    borderTopColor: colors.borderSubtle,
  },
  stat: { flexGrow: 1, minWidth: '28%', gap: 2 },
  line: { marginTop: space(3) },
  hint: {
    alignSelf: 'flex-start',
    marginTop: space(3),
    paddingHorizontal: space(3),
    paddingVertical: space(2),
    borderRadius: radius.md,
    backgroundColor: colors.accentBg,
  },
  hintText: { fontSize: 14, fontWeight: '600', color: colors.accent },
  barValue: { marginBottom: space(2), fontVariant: ['tabular-nums'] },
}));
