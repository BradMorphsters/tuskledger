/**
 * "▲ $120 vs Nov 1–21". More spending reads red and less green; for income
 * it is the other way round. Unlike Chip, long text wraps instead of
 * running off a narrow screen.
 */
import { StyleSheet, Text, View } from 'react-native';
import { useMask } from '../privacy';
import { formatCurrencyWhole, space, useTheme } from '../theme';
import type { Flow } from './sql';

interface Props {
  delta: number;
  /** What it's compared with: 'Nov 1–21', '3-month average'. */
  versus: string;
  flow?: Flow;
}

/** Under a dollar there is no change worth an arrow. */
export const isFlat = (delta: number) => Math.abs(delta) < 1;
export const arrow = (delta: number) => (delta > 0 ? '▲' : '▼');

export default function DeltaChip({ delta, versus, flow = 'spending' }: Props) {
  const { colors } = useTheme();
  const { mask, say } = useMask();
  const flat = isFlat(delta);
  const amount = formatCurrencyWhole(Math.abs(delta));
  const good = (delta < 0) === (flow === 'spending');
  const neutral = flat || flow === 'transfers';
  const fg = neutral ? colors.textMuted : good ? colors.income : colors.expense;
  const bg = neutral ? colors.surfaceElevated : good ? colors.incomeBg : colors.expenseBg;
  return (
    <View
      style={[styles.chip, { backgroundColor: bg }]}
      accessible
      accessibilityLabel={say(flat ? `About the same as ${versus}` : `${amount} ${delta > 0 ? 'more' : 'less'} than ${versus}`)}>
      <Text style={[styles.text, { color: fg }]}>
        {flat ? `Same as ${versus}` : `${mask(`${arrow(delta)} ${amount}`)} vs ${versus}`}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  chip: { maxWidth: '100%', paddingHorizontal: space(2.5), paddingVertical: space(1), borderRadius: 12 },
  text: { fontSize: 13, fontWeight: '600', fontVariant: ['tabular-nums'] },
});
