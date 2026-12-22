/**
 * Where the month's spending went: a ring of the biggest categories and a
 * list that names each one. Tapping the ring puts that slice in the
 * centre; tapping a row opens the category. "Other" unfolds in place.
 */
import { useMemo, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { DonutChart, donutRamp, type DonutSegment } from '../charts';
import Card from '../components/Card';
import MaskedText from '../components/MaskedText';
import MoneyText from '../components/MoneyText';
import type { SpendingMonth } from '../db/spendingQueries';
import { useMask } from '../privacy';
import { formatCurrencyWhole, layout, makeStyles, maxDisplayFontScale, space, useTheme } from '../theme';
import { breakdown, colorSlots, shareLabel, type CategoryAmount } from './breakdown';
import { arrow, isFlat } from './DeltaChip';
import { compareMonth, comparedPeriod } from './months';

interface Props {
  data: SpendingMonth;
  today: string;
  onOpen(category: string): void;
}

/** Selection key of the combined slice; no category has a blank name. */
const OTHER = '';
const COLOR_SLOTS = 15;

export default function CategoryCard({ data, today, onOpen }: Props) {
  const { colors, scheme, type } = useTheme();
  const styles = useStyles();
  const { hidden, mask } = useMask();
  const [picked, setPicked] = useState<string | null>(null);
  const [unfolded, setUnfolded] = useState(false);

  const { top, rest, total, refunded } = useMemo(() => breakdown(data.categories), [data.categories]);
  const otherAmount = rest.reduce((s, r) => s + r.amount, 0);

  const colorOf = useMemo(() => {
    const slots = colorSlots(top.map((r) => r.category), data.ranking, COLOR_SLOTS);
    const ramp = donutRamp(colors, COLOR_SLOTS, scheme === 'light');
    return (category: string) => ramp[slots.get(category) ?? 0];
  }, [top, data.ranking, colors, scheme]);

  const segments = useMemo<DonutSegment[]>(() => {
    const out: DonutSegment[] = top.map((r) => ({
      key: r.category, label: r.category, value: r.amount, color: colorOf(r.category),
    }));
    if (rest.length) out.push({ key: OTHER, label: 'Other', value: otherAmount, color: colors.textFaint });
    return out;
  }, [top, rest, otherAmount, colorOf, colors]);

  const c = compareMonth(data.monthly, data.month, today, data.first);
  const previous = c.previous ? comparedPeriod(c.previous.month, c) : null;
  // The slice may be gone after a month change; then show the total.
  const slice = segments.find((s) => s.key === picked);

  const row = (r: CategoryAmount, color: string, inset = false) => (
    <CategoryLine
      key={r.category}
      label={r.category}
      amount={r.amount}
      share={shareLabel(r.amount, total)}
      delta={previous ? r.amount - r.previous : null}
      versus={previous}
      color={color}
      inset={inset}
      onPress={() => onOpen(r.category)}
    />
  );

  return (
    <Card>
      <View style={styles.ring}>
        <DonutChart
          segments={segments}
          size={196}
          thickness={20}
          selectedKey={slice ? slice.key : null}
          onSelect={(s) => setPicked(s ? s.key : null)}
          formatValue={(v) => mask(formatCurrencyWhole(v))}
          accessibilityLabel={hidden ? 'Spending by category, amounts hidden' : undefined}>
          <Text style={[type.small, styles.centre]} numberOfLines={1} maxFontSizeMultiplier={maxDisplayFontScale}>
            {slice ? slice.label : 'Total'}
          </Text>
          <MoneyText value={slice ? slice.value : total} size="display" whole style={styles.centre} />
          {slice ? (
            <MaskedText style={type.small} maxFontSizeMultiplier={maxDisplayFontScale}>
              {shareLabel(slice.value, total)}
            </MaskedText>
          ) : null}
        </DonutChart>
      </View>
      {previous ? <Text style={[type.small, styles.versus]}>Change vs {previous}</Text> : null}
      {top.map((r) => row(r, colorOf(r.category)))}
      {rest.length ? (
        <CategoryLine
          label={`Other (${rest.length})`}
          amount={otherAmount}
          share={shareLabel(otherAmount, total)}
          delta={previous ? rest.reduce((s, r) => s + r.amount - r.previous, 0) : null}
          versus={previous}
          color={colors.textFaint}
          expanded={unfolded}
          onPress={() => setUnfolded(!unfolded)}
        />
      ) : null}
      {unfolded ? rest.map((r) => row(r, colors.textFaint, true)) : null}
      {refunded > 0 ? (
        <MaskedText style={[type.small, styles.note]}>
          Not in the ring: {formatCurrencyWhole(refunded)} back in categories where refunds were larger than purchases.
        </MaskedText>
      ) : null}
    </Card>
  );
}

function CategoryLine({ label, amount, share, delta, versus, color, inset = false, expanded, onPress }: {
  label: string;
  amount: number;
  share: string;
  delta: number | null;
  versus: string | null;
  color: string;
  inset?: boolean;
  /** Set on the row that unfolds; the others open a screen. */
  expanded?: boolean;
  onPress(): void;
}) {
  const { colors, type } = useTheme();
  const styles = useStyles();
  const { mask, say } = useMask();
  const flat = delta == null || isFlat(delta);
  const change = flat ? '' : formatCurrencyWhole(Math.abs(delta));
  const spoken = [
    label,
    formatCurrencyWhole(amount),
    `${share} of spending`,
    flat ? null : `${change} ${delta > 0 ? 'more' : 'less'} than ${versus}`,
  ].filter(Boolean).join(', ');
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={say(spoken)}
      accessibilityState={expanded === undefined ? undefined : { expanded }}
      style={({ pressed }) => [styles.row, inset && styles.inset, pressed && { opacity: 0.6 }]}>
      <View style={[styles.dot, { backgroundColor: color }]} />
      <View style={styles.name}>
        <Text style={type.body} numberOfLines={1}>{label}</Text>
        <Text style={type.small}>{mask(share)}</Text>
      </View>
      <View style={styles.figures}>
        <MoneyText value={amount} whole style={styles.amount} />
        {flat ? null : (
          <Text style={[styles.delta, { color: delta > 0 ? colors.expense : colors.income }]}>
            {mask(`${arrow(delta)} ${change}`)}
          </Text>
        )}
      </View>
      <Text style={styles.chevron} allowFontScaling={false}>
        {expanded === undefined ? '›' : expanded ? '⌃' : '⌄'}
      </Text>
    </Pressable>
  );
}

const useStyles = makeStyles(({ colors }) => ({
  ring: { alignItems: 'center', paddingVertical: space(2) },
  centre: { textAlign: 'center' },
  versus: { textAlign: 'right', marginTop: space(3), marginBottom: space(1), marginRight: space(5) },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: layout.minTouch + 8,
    paddingVertical: space(2),
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.borderSubtle,
  },
  inset: { paddingLeft: space(4) },
  dot: { width: 10, height: 10, borderRadius: 5, marginRight: space(3) },
  name: { flex: 1, minWidth: 0, marginRight: space(3) },
  figures: { alignItems: 'flex-end' },
  amount: { fontWeight: '600', textAlign: 'right' },
  delta: { fontSize: 13, lineHeight: 18, fontVariant: ['tabular-nums'], textAlign: 'right' },
  chevron: { width: space(5), fontSize: 17, color: colors.textFaint, textAlign: 'right' },
  note: { marginTop: space(3) },
}));
