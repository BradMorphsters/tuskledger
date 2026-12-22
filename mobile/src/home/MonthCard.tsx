/** This month: what is left of income after spending, and the two behind it. */
import { memo } from 'react';
import { Text, View } from 'react-native';
import MoneyText from '../components/MoneyText';
import ProgressBar from '../components/ProgressBar';
import SectionHeader from '../components/SectionHeader';
import type { MonthSummary } from '../db/queries';
import { monthName } from './attention';
import { useMask } from '../privacy';
import { formatCurrency, makeStyles, space, useTheme } from '../theme';
import { SectionAction, TapCard } from './parts';

function MonthCard({ month, now, onOpen }: { month: MonthSummary; now: Date; onOpen: () => void }) {
  const { colors, type } = useTheme();
  const styles = useStyles();
  const { say } = useMask();
  const name = monthName(now);
  const { income, spending, net, transactionCount: count } = month;
  const max = Math.max(income, spending, 1);
  const summary =
    count === 0
      ? `No transactions yet in ${name}`
      : `${name} so far: income ${say(formatCurrency(income))}, spending ${say(formatCurrency(spending))}, ` +
        `net ${net < 0 ? 'minus ' : ''}${say(formatCurrency(Math.abs(net)))}. Transfers excluded.`;

  return (
    <>
      <SectionHeader
        label="This month"
        right={<SectionAction label="Spending" spoken="Open Spending" onPress={onOpen} />}
      />
      <TapCard summary={summary} hint="Opens Spending" onPress={onOpen}>
        {count === 0 ? (
          <Text style={type.small}>No transactions yet in {name}.</Text>
        ) : (
          <>
            <Text style={type.caption}>Net so far in {name}</Text>
            <MoneyText value={net} size="display" tone="auto" signed whole style={styles.net} />
            <Flow label="Income" amount={income} max={max} color={colors.income} />
            <Flow label="Spending" amount={spending} max={max} color={colors.expense} />
            <Text style={[type.small, styles.note]}>
              {count} transaction{count === 1 ? '' : 's'} · transfers excluded
            </Text>
          </>
        )}
      </TapCard>
    </>
  );
}

export default memo(MonthCard);

function Flow({ label, amount, max, color }: { label: string; amount: number; max: number; color: string }) {
  const { type } = useTheme();
  const styles = useStyles();
  return (
    <View style={styles.flow}>
      <View style={styles.flowHeader}>
        <Text style={[type.body, styles.flowLabel]} numberOfLines={1}>
          {label}
        </Text>
        <MoneyText value={amount} />
      </View>
      <ProgressBar progress={amount / max} color={color} height={6} style={{ marginTop: space(1.5) }} />
    </View>
  );
}

const useStyles = makeStyles(() => ({
  net: { marginTop: space(1) },
  flow: { marginTop: space(4) },
  flowHeader: { flexDirection: 'row', alignItems: 'baseline', gap: space(3) },
  flowLabel: { flex: 1, minWidth: 0 },
  note: { marginTop: space(4) },
}));
