/** Projected balance by age, with the retirement age marked. */
import { useCallback, useMemo, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { LineChart, type ScrubPoint } from '../charts';
import MoneyText from '../components/MoneyText';
import type { RetirementDoc } from '../docs/types';
import { useMask } from '../privacy';
import { formatCurrencyWhole, makeStyles, space, useTheme } from '../theme';
import { agePosition, moneyLasts, retirementIndex } from './math';

export default function RetirementChart({ doc }: { doc: RetirementDoc }) {
  const { type } = useTheme();
  const styles = useStyles();
  const { hidden, mask } = useMask();
  const [scrub, setScrub] = useState<ScrubPoint | null>(null);
  const { series } = doc;
  const data = useMemo(() => series.map((p) => ({ x: p.age, y: p.balance })), [series]);
  const formatValue = useCallback((v: number) => mask(formatCurrencyWhole(v)), [mask]);
  if (series.length < 2) return null;

  const first = series[0];
  const last = series[series.length - 1];
  const resting = series[retirementIndex(series)];
  const point = (scrub && series[scrub.index]) ?? resting;
  // With no inset, axis or end dot, the chart maps ages across its full width.
  const mark = agePosition(series, resting.age);
  return (
    <View>
      <Text style={type.small}>{`Age ${point.age} · ${point.year}`}</Text>
      <MoneyText value={point.balance} size="title" whole />
      <View style={styles.chart}>
        <LineChart
          data={data}
          height={180}
          includeZero
          scrubbable
          onScrub={setScrub}
          formatValue={formatValue}
          accessibilityLabel={
            hidden
              ? 'Projected balance by age chart, amounts hidden'
              : `Projected balance by age chart. ${formatCurrencyWhole(first.balance)} at ${first.age}, ${
                formatCurrencyWhole(resting.balance)} at ${resting.age}, when withdrawals start. ${moneyLasts(doc)}.`
          }
        />
        {mark != null ? (
          <View pointerEvents="none" style={[styles.mark, { left: `${mark * 100}%` }]} />
        ) : null}
      </View>
      <View style={styles.axis} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
        <Text style={type.small}>{first.age}</Text>
        <Text style={[type.small, styles.middle]}>{`Line marks retiring at ${resting.age}`}</Text>
        <Text style={type.small}>{last.age}</Text>
      </View>
    </View>
  );
}

const useStyles = makeStyles(({ colors }) => ({
  chart: { marginTop: space(2) },
  mark: {
    position: 'absolute',
    top: 0,
    bottom: 0,
    width: 0,
    borderLeftWidth: StyleSheet.hairlineWidth * 2,
    borderLeftColor: colors.textFaint,
  },
  axis: { flexDirection: 'row', justifyContent: 'space-between', gap: space(2), marginTop: space(1) },
  middle: { flex: 1, textAlign: 'center' },
}));
