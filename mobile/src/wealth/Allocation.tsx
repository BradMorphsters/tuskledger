/**
 * Allocation donut with its legend. Tapping either one selects a slice and
 * the centre reads it out. `compact` puts them side by side for the summary
 * card; at large text sizes it stacks instead.
 */
import { useState } from 'react';
import { Pressable, Text, useWindowDimensions, View } from 'react-native';
import { DonutChart, donutRamp } from '../charts';
import MaskedText from '../components/MaskedText';
import MoneyText from '../components/MoneyText';
import { haptic } from '../haptics';
import { useMask } from '../privacy';
import {
  extraColors,
  formatCurrency,
  layout,
  makeStyles,
  maxDisplayFontScale,
  radius,
  space,
  type Theme,
  useTheme,
} from '../theme';
import { BALANCE_ONLY, percent, type Slice } from './math';

/**
 * A fixed colour per asset class, so a class keeps its colour when prices
 * reorder the slices. Classes Plaid adds later take the spare tints in
 * alphabetical order.
 */
function classColors(slices: readonly Slice[], { colors, scheme }: Theme): Map<string, string> {
  const ramp = donutRamp(colors, 10, scheme === 'light');
  const fixed: Record<string, string> = {
    Stocks: ramp[0],
    ETFs: ramp[1],
    Funds: ramp[2],
    Bonds: extraColors[scheme].violet,
    Cash: ramp[3],
    Crypto: ramp[4],
    Options: ramp[6],
    Other: ramp[7],
    [BALANCE_ONLY]: colors.textMuted,
  };
  const spare = [ramp[5], ramp[8], ramp[9]];
  const unknown = slices.map((s) => s.key).filter((k) => !(k in fixed)).sort();
  return new Map(
    slices.map((s) => [s.key, fixed[s.key] ?? spare[unknown.indexOf(s.key) % spare.length]]),
  );
}

/** Accounts take ramp slots by id, so a price move can't swap colours. */
function accountColors(slices: readonly Slice[], { colors, scheme }: Theme): Map<string, string> {
  const ramp = donutRamp(colors, slices.length, scheme === 'light');
  const keys = slices.map((s) => s.key).sort((a, b) => Number(a) - Number(b));
  return new Map(keys.map((k, i) => [k, ramp[i]]));
}

interface Props {
  slices: Slice[];
  by: 'class' | 'account';
  compact?: boolean;
}

export default function Allocation({ slices, by, compact = false }: Props) {
  const theme = useTheme();
  const { type } = theme;
  const styles = useStyles();
  const { hidden, say } = useMask();
  const { fontScale } = useWindowDimensions();
  const [selectedKey, setSelectedKey] = useState<string | null>(null);

  const total = slices.reduce((s, x) => s + x.value, 0);
  if (!(total > 0)) return null;
  const palette = by === 'class' ? classColors(slices, theme) : accountColors(slices, theme);
  const segments = slices.map((s) => ({ ...s, color: palette.get(s.key) }));
  const selected = slices.find((s) => s.key === selectedKey) ?? null;
  const share = (s: Slice) => percent(s.value / total);
  const sideBySide = compact && fontScale <= maxDisplayFontScale;
  // The compact ring sits right under the total, so it leads with a slice.
  const centre = selected ?? (compact ? slices[0] : null);

  return (
    <View style={sideBySide ? styles.side : undefined}>
      <DonutChart
        segments={segments}
        size={compact ? 136 : 196}
        thickness={compact ? 14 : 18}
        selectedKey={selected?.key ?? null}
        onSelect={(s) => setSelectedKey(s?.key ?? null)}
        accessibilityLabel={
          hidden
            ? 'Allocation chart, amounts hidden'
            : `Allocation: ${slices.map((s) => `${s.label} ${share(s)}`).join(', ')}`
        }
        style={styles.donut}>
        <Text style={styles.centreLabel} numberOfLines={1} maxFontSizeMultiplier={1}>
          {centre ? centre.label : 'Total'}
        </Text>
        {centre ? (
          <>
            <MaskedText
              style={[styles.centreValue, compact && styles.centreCompact]}
              maxFontSizeMultiplier={1}>
              {share(centre)}
            </MaskedText>
            {compact ? null : <MoneyText value={centre.value} size="small" tone="muted" whole />}
          </>
        ) : (
          <MoneyText value={total} size="display" whole style={styles.centreValue} />
        )}
      </DonutChart>
      <View style={sideBySide ? styles.legendSide : styles.legend}>
        {segments.map((s) => {
          const on = s.key === selected?.key;
          return (
            <Pressable
              key={s.key}
              onPress={() => {
                haptic.selection();
                setSelectedKey(on ? null : s.key);
              }}
              accessibilityRole="button"
              accessibilityState={{ selected: on }}
              accessibilityLabel={`${s.label}, ${say(share(s))}, ${say(formatCurrency(s.value))}`}
              accessibilityHint={on ? 'Clears the selection' : 'Highlights this part of the chart'}
              style={({ pressed }) => [
                styles.item,
                compact && styles.itemCompact,
                on && styles.itemOn,
                pressed && { opacity: 0.6 },
              ]}>
              <View style={[styles.dot, { backgroundColor: s.color }]} />
              <Text style={[compact ? type.small : type.body, styles.itemLabel]} numberOfLines={1}>
                {s.label}
              </Text>
              <MaskedText style={[compact ? type.small : type.body, styles.itemShare]}>
                {share(s)}
              </MaskedText>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

const useStyles = makeStyles(({ colors, type }) => ({
  side: { flexDirection: 'row', alignItems: 'center', gap: space(4) },
  donut: { alignSelf: 'center' },
  centreLabel: { ...type.small, color: colors.textMuted },
  centreValue: {
    fontSize: 22,
    fontWeight: '700',
    color: colors.text,
    fontVariant: ['tabular-nums'],
    marginTop: 2,
  },
  centreCompact: { fontSize: 19 },
  legend: { marginTop: space(3) },
  legendSide: { flex: 1, minWidth: 0 },
  item: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space(2),
    minHeight: layout.minTouch,
    marginHorizontal: -space(2),
    paddingHorizontal: space(2),
    borderRadius: radius.sm,
  },
  itemCompact: { minHeight: 34 },
  itemOn: { backgroundColor: colors.surfaceElevated },
  dot: { width: 10, height: 10, borderRadius: 5 },
  itemLabel: { flex: 1, minWidth: 0, color: colors.text },
  itemShare: { color: colors.textMuted, fontVariant: ['tabular-nums'] },
}));
