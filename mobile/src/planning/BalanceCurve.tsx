/**
 * What is owed over time, from the laptop's yearly points: one solid line
 * and, optionally, an alternative plan dashed. The legend doubles as the
 * readout while scrubbing.
 */
import { useCallback, useMemo, useState } from 'react';
import { Text, View } from 'react-native';
import { LineChart, type ScrubPoint } from '../charts';
import MoneyText from '../components/MoneyText';
import type { DatedBalance } from '../docs/types';
import { monthYear } from '../format/dates';
import { useMask } from '../privacy';
import { formatCurrencyWhole, makeStyles, space, useTheme } from '../theme';
import { balanceOn, curvePoints } from './math';
import { LineKey } from './parts';

interface Props {
  name: string;
  curve: DatedBalance[];
  alternative?: { name: string; curve: DatedBalance[] };
}

export default function BalanceCurve({ name, curve, alternative }: Props) {
  const { colors, type } = useTheme();
  const styles = useStyles();
  const { hidden, mask } = useMask();
  const [scrub, setScrub] = useState<ScrubPoint | null>(null);
  const altCurve = alternative?.curve;
  const data = useMemo(() => curvePoints(curve), [curve]);
  const baseline = useMemo(() => (altCurve ? curvePoints(altCurve) : undefined), [altCurve]);
  const formatValue = useCallback((v: number) => mask(formatCurrencyWhole(v)), [mask]);
  if (curve.length < 2) return null;

  const first = curve[0];
  const last = curve[curve.length - 1];
  const at = scrub ? String(scrub.x) : first.date;
  const altLast = altCurve?.[altCurve.length - 1];
  const end = altLast && altLast.date > last.date ? altLast.date : last.date;
  const describe = (label: string, to: DatedBalance) =>
    `${label} goes from ${formatCurrencyWhole(first.balance)} today to ${formatCurrencyWhole(to.balance)} in ${monthYear(to.date)}`;

  return (
    <View>
      <Text style={type.caption}>{scrub ? monthYear(at) : 'Today'}</Text>
      <View style={styles.readout}>
        <Side name={name} color={colors.accent} value={scrub ? scrub.y : first.balance} />
        {alternative && altCurve ? (
          <Side name={alternative.name} color={colors.link} dashed value={balanceOn(altCurve, at)} />
        ) : null}
      </View>
      <LineChart
        data={data}
        baseline={baseline}
        baselineColor={colors.link}
        height={150}
        includeZero
        scrubbable
        onScrub={setScrub}
        formatValue={formatValue}
        accessibilityLabel={
          hidden
            ? 'Balance over time chart, amounts hidden'
            : `Balance over time chart. ${describe(name, last)}.${
              alternative && altLast ? ` ${describe(alternative.name, altLast)}.` : ''}`
        }
        style={{ marginTop: space(2) }}
      />
      <View style={styles.axis} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
        <Text style={type.small}>{first.date.slice(0, 4)}</Text>
        <Text style={type.small}>{end.slice(0, 4)}</Text>
      </View>
    </View>
  );
}

function Side({ name, color, dashed, value }: { name: string; color: string; dashed?: boolean; value: number | null }) {
  const { type } = useTheme();
  const styles = useStyles();
  return (
    <View style={styles.side}>
      <View style={styles.key}>
        <LineKey color={color} dashed={dashed} />
        <Text style={[type.small, styles.name]} numberOfLines={1}>{name}</Text>
      </View>
      <MoneyText value={value} size="title" whole />
    </View>
  );
}

const useStyles = makeStyles(() => ({
  readout: { flexDirection: 'row', gap: space(4), marginTop: space(1.5) },
  side: { flex: 1, minWidth: 0, gap: 2 },
  key: { flexDirection: 'row', alignItems: 'center', gap: space(1.5) },
  name: { flexShrink: 1 },
  axis: { flexDirection: 'row', justifyContent: 'space-between', marginTop: space(1) },
}));
