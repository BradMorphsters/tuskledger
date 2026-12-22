/**
 * One position: ticker and name, value, weight, and gain where a cost
 * basis exists. Used by the Wealth summary and the Investments list.
 */
import { memo } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import MaskedText from '../components/MaskedText';
import MoneyText from '../components/MoneyText';
import { useMask } from '../privacy';
import { formatCurrency, layout, makeStyles, space, useTheme } from '../theme';
import { percent, type Position, signedPercent, weight } from './math';

interface Props {
  position: Position;
  /** Portfolio value the weight is measured against. */
  total: number;
  first: boolean;
  /** Must be stable for the memo to help. */
  onOpen(holdingId: number): void;
}

function PositionRow({ position: p, total, first, onOpen }: Props) {
  const { colors, type } = useTheme();
  const styles = useStyles();
  const { say } = useMask();
  const share = weight(p.value, total);
  const accounts = p.lots.length > 1 ? `${p.lots.length} accounts` : '';
  const up = (p.gainPct ?? 0) >= 0;

  // flex + minWidth 0 on the left column: without it Yoga sizes the column
  // to its text and a long fund name pushes the value off the screen.
  return (
    <Pressable
      onPress={() => onOpen(p.id)}
      accessibilityRole="button"
      accessibilityHint="Shows this holding"
      accessibilityLabel={[
        p.title,
        p.subtitle,
        say(formatCurrency(p.value)),
        share == null ? '' : `${say(percent(share))} of portfolio`,
        p.gainPct == null ? '' : `${up ? 'up' : 'down'} ${say(percent(Math.abs(p.gainPct)))}`,
        accounts,
      ].filter(Boolean).join(', ')}
      style={({ pressed }) => [styles.row, !first && styles.divider, pressed && { opacity: 0.6 }]}>
      <View style={styles.left}>
        <Text style={[type.body, styles.title]} numberOfLines={1}>
          {p.title}
        </Text>
        {p.subtitle ? (
          <Text style={type.small} numberOfLines={1}>
            {p.subtitle}
          </Text>
        ) : null}
        {share == null && !accounts ? null : (
          <MaskedText style={[type.small, styles.figures]} numberOfLines={1}>
            {[share == null ? '' : `${percent(share)} of portfolio`, accounts]
              .filter(Boolean)
              .join(' · ')}
          </MaskedText>
        )}
      </View>
      <View style={styles.right}>
        <MoneyText value={p.value} />
        {p.gainPct == null ? null : (
          <MaskedText
            style={[styles.gain, { color: up ? colors.income : colors.expense }]}
            numberOfLines={1}>
            {signedPercent(p.gainPct)}
          </MaskedText>
        )}
      </View>
      <Text style={styles.chevron}>›</Text>
    </Pressable>
  );
}

export default memo(PositionRow);

const useStyles = makeStyles(({ colors }) => ({
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: layout.cardPad,
    paddingVertical: space(3),
    minHeight: layout.minTouch + 8,
  },
  divider: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border },
  left: { flex: 1, minWidth: 0, marginRight: space(3) },
  title: { fontWeight: '600' },
  figures: { fontVariant: ['tabular-nums'] },
  right: { alignItems: 'flex-end' },
  gain: { fontSize: 13, fontWeight: '600', marginTop: 2, fontVariant: ['tabular-nums'] },
  chevron: { fontSize: 18, color: colors.textFaint, marginLeft: space(2) },
}));
