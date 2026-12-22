/** Spent this month, how that compares, and what came in. */
import { Text, View } from 'react-native';
import Card from '../components/Card';
import MoneyText from '../components/MoneyText';
import type { SpendingMonth } from '../db/spendingQueries';
import { makeStyles, space, useTheme } from '../theme';
import DeltaChip from './DeltaChip';
import { compareMonth, comparedPeriod, longMonth } from './months';

export default function SummaryCard({ data, today }: { data: SpendingMonth; today: string }) {
  const { type } = useTheme();
  const styles = useStyles();
  const c = compareMonth(data.monthly, data.month, today, data.first);
  const net = data.income - data.spending;
  return (
    <Card>
      <Text style={type.small}>{c.partial ? 'Spent this month' : `Spent in ${longMonth(data.month)}`}</Text>
      <MoneyText value={data.spending} size="hero" whole />
      {c.previous || c.average ? (
        <View style={styles.chips}>
          {c.previous ? <DeltaChip delta={c.previous.delta} versus={comparedPeriod(c.previous.month, c)} /> : null}
          {c.average ? (
            <DeltaChip
              delta={c.average.delta}
              versus={`${c.average.months}-month average${c.partial ? ` by day ${c.day}` : ''}`}
            />
          ) : null}
        </View>
      ) : null}
      <View style={styles.flows}>
        <View style={styles.flow}>
          <Text style={type.small}>Income</Text>
          <MoneyText value={data.income} size="title" whole tone={data.income > 0 ? 'income' : 'muted'} />
        </View>
        <View style={styles.flow}>
          <Text style={type.small}>Net</Text>
          <MoneyText value={net} size="title" whole signed tone="auto" />
        </View>
      </View>
    </Card>
  );
}

const useStyles = makeStyles(({ colors }) => ({
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: space(2), marginTop: space(2.5) },
  flows: {
    flexDirection: 'row',
    marginTop: space(4),
    paddingTop: space(3),
    borderTopWidth: 1,
    borderTopColor: colors.borderSubtle,
  },
  flow: { flex: 1, gap: 2 },
}));
