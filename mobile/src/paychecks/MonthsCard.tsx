/** Twelve months of pay: what arrived, then what the schedules promise. */
import { useMemo, useState } from 'react';
import { Text, View } from 'react-native';
import { BarChart, compactCurrency } from '../charts';
import { mixHex } from '../charts/color';
import Card from '../components/Card';
import MaskedText from '../components/MaskedText';
import MoneyText from '../components/MoneyText';
import { useMask } from '../privacy';
import { formatCurrencyWhole, makeStyles, space, useTheme } from '../theme';
import type { PayBar } from './view';

export default function MonthsCard({ bars, oneEarner }: { bars: PayBar[]; oneEarner: boolean }) {
  const { colors, type } = useTheme();
  const styles = useStyles();
  const { hidden, mask } = useMask();
  const [picked, setPicked] = useState<string | null>(null);
  const paint = useMemo(
    () => ({
      actual: colors.income,
      expected: mixHex(colors.income, colors.surface, 0.55),
      extra: colors.accent,
    }),
    [colors],
  );
  const data = useMemo(
    () =>
      bars.map((b) => ({
        key: b.month,
        label: b.short,
        value: b.value,
        color: b.actual ? paint.actual : b.extra ? paint.extra : paint.expected,
      })),
    [bars, paint],
  );
  const found = bars.findIndex((b) => b.month === picked);
  const now = bars.findIndex((b) => !b.actual);
  const index = found >= 0 ? found : now >= 0 ? now : bars.length - 1;
  const b = bars[index];
  const extras = bars.filter((x) => x.extra && !x.actual);
  const extraWord = oneEarner && extras.length > 0 ? `${extras[0].checks}-paycheck months` : 'Months with an extra paycheck';

  return (
    <Card>
      <Text style={type.small}>{`${b.label} · ${b.actual ? 'received' : 'expected'}`}</Text>
      <MoneyText value={b.value} size="display" whole />
      <MaskedText style={type.small}>
        {`${b.checks} paycheck${b.checks === 1 ? '' : 's'}`}
        {!b.actual && b.received > 0 ? ` · ${formatCurrencyWhole(b.received)} received so far` : ''}
        {b.extra ? ' · one more than usual' : ''}
      </MaskedText>
      <BarChart
        data={data}
        height={150}
        selectedIndex={index}
        onSelect={(i) => {
          if (i != null) setPicked(bars[i].month);
        }}
        labelWidth={26}
        formatValue={(v) => mask(compactCurrency(v))}
        accessibilityLabel={
          hidden
            ? 'Paychecks by month, bar chart, amounts hidden'
            : `Paychecks by month, bar chart. ${bars
                .map((x) => `${x.label} ${x.actual ? '' : 'expected '}${formatCurrencyWhole(x.value)}`)
                .join(', ')}`
        }
        style={styles.chart}
      />
      <View style={styles.legend} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
        {bars.some((x) => x.actual) ? <Key color={paint.actual} label="Received" /> : null}
        <Key color={paint.expected} label="Expected" />
        {extras.length > 0 ? <Key color={paint.extra} label="Expected, extra paycheck" /> : null}
      </View>
      {extras.length > 0 ? (
        <Text style={[type.small, styles.extras]}>{`${extraWord}: ${extras.map((x) => x.label).join(', ')}`}</Text>
      ) : null}
    </Card>
  );
}

function Key({ color, label }: { color: string; label: string }) {
  const { type } = useTheme();
  const styles = useStyles();
  return (
    <View style={styles.key}>
      <View style={[styles.swatch, { backgroundColor: color }]} />
      <Text style={type.small}>{label}</Text>
    </View>
  );
}

const useStyles = makeStyles(() => ({
  chart: { marginTop: space(4) },
  legend: { flexDirection: 'row', flexWrap: 'wrap', gap: space(3), marginTop: space(3) },
  key: { flexDirection: 'row', alignItems: 'center', gap: space(1.5) },
  swatch: { width: 10, height: 10, borderRadius: 3 },
  extras: { marginTop: space(3) },
}));
