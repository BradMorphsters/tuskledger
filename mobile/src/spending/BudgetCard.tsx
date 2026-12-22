/** The month's budget: the overall bar, then every line, most at risk first. */
import { Pressable, StyleSheet, Text, View } from 'react-native';
import Card from '../components/Card';
import ProgressBar from '../components/ProgressBar';
import type { MonthBudget } from '../db/spendingQueries';
import { useMask } from '../privacy';
import { formatCurrencyWhole, layout, makeStyles, type Palette, space, useTheme } from '../theme';
import { budgetTone, usedShare } from './breakdown';
import { dayOf, daysInMonth, monthOf } from './months';

const barColor = (colors: Palette) => ({
  ok: colors.accent,
  warning: colors.warning,
  expense: colors.expense,
});

interface Props {
  budget: MonthBudget;
  month: string;
  today: string;
  onOpen(category: string): void;
}

export default function BudgetCard({ budget, month, today, onOpen }: Props) {
  const { type } = useTheme();
  const styles = useStyles();
  return (
    <Card>
      <BudgetMeter label="Overall" spent={budget.spent} limit={budget.limit} big />
      <Text style={[type.small, styles.day]}>
        {month === monthOf(today) ? `Day ${dayOf(today)} of ${daysInMonth(month)}` : 'Month finished'}
      </Text>
      {budget.lines.map((l) => (
        <BudgetMeter
          key={l.category}
          label={l.category}
          spent={l.spent}
          limit={l.limit}
          onPress={() => onOpen(l.category)}
        />
      ))}
    </Card>
  );
}

/** One budget as text and a bar. Also used on the category page. */
export function BudgetMeter({ label, spent, limit, big = false, onPress }: {
  label: string;
  spent: number;
  limit: number;
  big?: boolean;
  /** Makes it a list row that opens something. */
  onPress?(): void;
}) {
  const { colors, type } = useTheme();
  const styles = useStyles();
  const { mask, say } = useMask();
  const used = usedShare(spent, limit);
  const tone = budgetTone(spent, limit);
  const left = limit - spent;
  const status = `${formatCurrencyWhole(Math.abs(left))} ${left < 0 ? 'over' : 'left'}`;
  const progress = `${formatCurrencyWhole(spent)} of ${formatCurrencyWhole(limit)}`;
  return (
    <Pressable
      onPress={onPress}
      disabled={!onPress}
      accessible
      accessibilityRole={onPress ? 'button' : 'text'}
      accessibilityLabel={say(`${label}, ${progress}, ${status}`)}
      style={({ pressed }) => [onPress && styles.line, pressed && { opacity: 0.6 }]}>
      <View style={styles.top}>
        <Text style={[big ? type.h2 : type.body, styles.label]} numberOfLines={1}>{label}</Text>
        <Text style={[styles.status, { color: tone === 'ok' ? colors.textMuted : colors[tone] }]}>
          {mask(status)}
        </Text>
      </View>
      <ProgressBar progress={Math.min(1, used)} color={barColor(colors)[tone]} height={big ? 8 : 5} style={styles.bar} />
      <Text style={[type.small, styles.progress]}>{mask(progress)}</Text>
    </Pressable>
  );
}

const useStyles = makeStyles(({ colors }) => ({
  day: { marginBottom: space(3) },
  line: {
    minHeight: layout.minTouch,
    paddingVertical: space(3),
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.borderSubtle,
  },
  top: { flexDirection: 'row', alignItems: 'baseline', justifyContent: 'space-between', gap: space(3) },
  label: { flex: 1 },
  status: { fontSize: 14, fontWeight: '600', fontVariant: ['tabular-nums'], textAlign: 'right' },
  bar: { marginTop: space(2) },
  progress: { marginTop: space(1.5), fontVariant: ['tabular-nums'] },
}));
