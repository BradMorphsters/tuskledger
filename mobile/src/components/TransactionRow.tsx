/**
 * TransactionRow — the canonical transaction list row.
 *
 *   [glyph circle]  Merchant name             amount
 *                   Jun 9 · Groceries · Chase
 *
 * Amount semantics follow Plaid: positive = money out, negative =
 * money in. Income renders green with an explicit +; transfers render
 * muted; pending rows dim the glyph and italicize the amount.
 *
 * Read-only by design: with onPress the row opens a detail sheet; the
 * phone never edits.
 */
import { Pressable, StyleSheet, Text, View } from 'react-native';
import type { TransactionRow as Tx } from '../db/queries';
import { useMask } from '../privacy';
import { formatCurrency, formatDate, layout, space, useTheme } from '../theme';
import { categoryGlyph } from './categoryGlyph';
import MaskedText from './MaskedText';

interface Props {
  tx: Tx;
  /** Hide the account label when the list is already account-scoped. */
  showAccount?: boolean;
  onPress?: () => void;
}

export default function TransactionRow({ tx, showAccount = true, onPress }: Props) {
  const { colors, type } = useTheme();
  const { say } = useMask();
  const isIncome = tx.amount < 0;
  const glyph = categoryGlyph(tx.effective_category, colors);

  const meta = [
    formatDate(tx.date),
    tx.effective_category,
    showAccount && tx.account_label ? tx.account_label : null,
  ]
    .filter(Boolean)
    .join(' · ');

  // A refund is money back against a category, not income: keep it
  // neutral so the row doesn't read like a paycheck.
  const amountColor = tx.is_transfer || tx.is_refund
    ? colors.textMuted
    : isIncome
      ? colors.income
      : colors.text;

  return (
    <Pressable
      onPress={onPress}
      disabled={!onPress}
      accessibilityRole={onPress ? 'button' : undefined}
      accessibilityHint={onPress ? 'Shows transaction details' : undefined}
      style={({ pressed }) => [styles.row, pressed && onPress ? { opacity: 0.6 } : null]}
      accessibilityLabel={`${tx.effective_name}, ${say(formatCurrency(Math.abs(tx.amount)))}${tx.is_refund ? ' refunded' : isIncome ? ' received' : ''}, ${meta}${tx.pending ? ', pending' : ''}`}>
      <View style={[styles.glyph, { backgroundColor: glyph.bg }, tx.pending && styles.pendingGlyph]}>
        {glyph.emoji ? (
          <Text style={styles.glyphEmoji}>{glyph.emoji}</Text>
        ) : (
          <Text style={[styles.glyphInitial, { color: glyph.fg }]}>
            {glyph.initial}
          </Text>
        )}
      </View>
      <View style={styles.middle}>
        <Text style={type.body} numberOfLines={1}>
          {tx.effective_name}
        </Text>
        <Text style={[type.small, styles.meta]} numberOfLines={1}>
          {meta}
          {tx.is_refund ? ' · refund' : ''}
          {tx.pending ? ' · pending' : ''}
        </Text>
      </View>
      <MaskedText
        style={[
          styles.amount,
          { color: amountColor },
          tx.pending && styles.pendingAmount,
        ]}
        numberOfLines={1}>
        {isIncome ? '+' : ''}
        {formatCurrency(-tx.amount)}
      </MaskedText>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: layout.minTouch + 8,
    paddingVertical: space(2.5),
  },
  // Only the glyph: dimmed text falls under 4.5:1 on the light theme.
  pendingGlyph: {
    opacity: 0.5,
  },
  glyph: {
    width: 38,
    height: 38,
    borderRadius: 19,
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: space(3),
  },
  glyphEmoji: { fontSize: 17 },
  glyphInitial: { fontSize: 16, fontWeight: '700' },
  middle: {
    flex: 1,
    flexShrink: 1,
    minWidth: 0,
    marginRight: space(3),
  },
  meta: { marginTop: 2 },
  amount: {
    fontSize: 16,
    fontVariant: ['tabular-nums'],
    textAlign: 'right',
  },
  pendingAmount: {
    fontStyle: 'italic',
  },
});
