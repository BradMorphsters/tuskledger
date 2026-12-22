/** What is owed, each balance with its share of the total. */
import { Text, View } from 'react-native';
import Card from '../components/Card';
import MaskedText from '../components/MaskedText';
import MoneyText from '../components/MoneyText';
import ProgressBar from '../components/ProgressBar';
import SectionHeader from '../components/SectionHeader';
import type { AccountBreakdownGroup } from '../db/queries';
import { useMask } from '../privacy';
import { formatCurrency, makeStyles, space, useTheme } from '../theme';
import { debts, percent } from './math';

export default function DebtCard({ groups }: { groups: AccountBreakdownGroup[] }) {
  const { colors, type } = useTheme();
  const styles = useStyles();
  const { say } = useMask();
  const list = debts(groups);
  // Congratulate only someone who has a card or loan to be clear of.
  if (list.length === 0) {
    return groups.some((g) => g.side === 'liability') ? (
      <>
        <SectionHeader label="Debt" />
        <Card>
          <Text style={type.body}>All clear. You don't owe anything.</Text>
        </Card>
      </>
    ) : null;
  }
  return (
    <>
      <SectionHeader label="Debt" right={<Text style={type.small}>Share of total</Text>} />
      <Card>
        <View style={{ gap: space(4) }}>
          {list.map((d) => (
            <View
              key={d.key}
              accessible
              accessibilityLabel={`${d.name}, ${d.kind}, ${say(formatCurrency(d.balance))}, ${say(percent(d.share))} of total debt`}>
              <View style={styles.line}>
                <Text style={[type.body, styles.name]} numberOfLines={1}>
                  {d.name}
                </Text>
                <MoneyText value={d.balance} />
              </View>
              <ProgressBar
                progress={d.share}
                color={colors.expense}
                height={6}
                style={{ marginVertical: space(1.5) }}
              />
              <View style={styles.line}>
                <Text style={[type.small, styles.name]}>{d.kind}</Text>
                <MaskedText style={[type.small, styles.share]}>{percent(d.share)}</MaskedText>
              </View>
            </View>
          ))}
        </View>
      </Card>
    </>
  );
}

const useStyles = makeStyles(() => ({
  line: { flexDirection: 'row', alignItems: 'baseline' },
  name: { flex: 1, minWidth: 0, paddingRight: space(3) },
  share: { fontVariant: ['tabular-nums'] },
}));
