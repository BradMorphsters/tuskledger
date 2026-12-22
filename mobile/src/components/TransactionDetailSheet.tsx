/**
 * TransactionDetailSheet — tap a transaction row to see everything the
 * phone knows about it: amount, date, account, category, flags
 * (pending / transfer / refund), the bank's original description, notes,
 * and how often you spend at this merchant.
 *
 * Read-only (the phone never edits). Links lead on to the account, the
 * merchant and the category. The last two appear when the host passes
 * onOpenMerchant / onOpenCategory, which must close the sheet and then
 * push. Without onOpenMerchant, onFilterMerchant keeps the older link
 * under the merchant's totals.
 *
 * A plain RN Modal rather than a navigation screen: a page sheet is the
 * iOS-native shape for "details of one row". Close it before pushing a
 * route, or the new screen opens underneath.
 */
import { useEffect, useState } from 'react';
import { Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { merchantStats, MerchantStats, TransactionRow as Tx } from '../db/queries';
import { longDate } from '../format/dates';
import { useMask } from '../privacy';
import {
  formatCurrency,
  layout,
  makeStyles,
  maxDisplayFontScale,
  radius,
  space,
  useTheme,
} from '../theme';
import { categoryGlyph } from './categoryGlyph';
import Chip from './Chip';
import MaskedText from './MaskedText';

interface Props {
  tx: Tx | null;
  onClose(): void;
  onFilterAccount(accountId: number): void;
  onFilterMerchant?(merchant: string): void;
  /** "More from this merchant". Gets the resolved name, tx.effective_name. */
  onOpenMerchant?(merchant: string): void;
  /** "More in this category". Gets tx.effective_category. */
  onOpenCategory?(category: string): void;
}

type Links = Omit<Props, 'tx'>;

export default function TransactionDetailSheet({ tx, ...links }: Props) {
  const [stats, setStats] = useState<MerchantStats | null>(null);

  useEffect(() => {
    setStats(null);
    if (!tx || tx.is_transfer) return;
    let cancelled = false;
    merchantStats(tx.effective_name).then((s) => {
      if (!cancelled) setStats(s);
    }, () => {
      // The totals are an extra; the sheet is fine without them.
    });
    return () => {
      cancelled = true;
    };
  }, [tx?.id]);

  return (
    <Modal
      visible={!!tx}
      animationType="slide"
      presentationStyle="pageSheet"
      onRequestClose={links.onClose}>
      {tx ? <Body tx={tx} stats={stats} {...links} /> : null}
    </Modal>
  );
}

function Body({
  tx, stats, onClose, onFilterAccount, onFilterMerchant, onOpenMerchant, onOpenCategory,
}: Links & { tx: Tx; stats: MerchantStats | null }) {
  const { colors, type } = useTheme();
  const styles = useStyles();
  const { mask } = useMask();
  const glyph = categoryGlyph(tx.effective_category, colors);
  const isIncome = tx.amount < 0;
  const kind = tx.is_transfer ? 'Transfer' : tx.is_refund ? 'Refund' : isIncome ? 'Money in' : 'Money out';
  const amountColor = tx.is_transfer || tx.is_refund
    ? colors.textMuted
    : isIncome ? colors.income : colors.text;
  const showOriginal = tx.name && tx.name.trim() !== tx.effective_name.trim();

  return (
    <View style={styles.sheet}>
      <View style={styles.topBar}>
        <View style={styles.grabber} />
        <Pressable onPress={onClose} hitSlop={12} accessibilityRole="button" accessibilityLabel="Close">
          <Text style={styles.done}>Done</Text>
        </Pressable>
      </View>
      <ScrollView contentContainerStyle={styles.content}>
        <View style={[styles.glyph, { backgroundColor: glyph.bg }]}>
          {glyph.emoji ? (
            <Text style={styles.glyphEmoji}>{glyph.emoji}</Text>
          ) : (
            <Text style={[styles.glyphInitial, { color: glyph.fg }]}>{glyph.initial}</Text>
          )}
        </View>
        <Text style={styles.merchant} numberOfLines={2}>{tx.effective_name}</Text>
        <MaskedText style={[styles.amount, { color: amountColor }]} maxFontSizeMultiplier={maxDisplayFontScale}>
          {isIncome ? '+' : ''}{formatCurrency(-tx.amount)}
        </MaskedText>
        <View style={styles.flags}>
          <Chip small label={kind} />
          {tx.pending ? <Chip small tone="warning" label="Pending" /> : null}
        </View>

        <View style={styles.card}>
          <Field label="Date" value={longDate(tx.date)} />
          <Field label="Account" value={tx.account_label || '—'}
            action="All from this account" onAction={() => onFilterAccount(tx.account_id)} />
          <Field label="Category" value={tx.effective_category}
            sub={tx.custom_category && tx.category && tx.custom_category !== tx.category
              ? `Bank labeled it ${tx.category}` : undefined} />
          {/* Banks and people write amounts into free text, so mask these too. */}
          {showOriginal ? <Field label="Bank description" value={mask(tx.name)} mono /> : null}
          {tx.notes ? <Field label="Notes" value={mask(tx.notes)} last /> : null}
        </View>

        {stats && stats.count > 0 ? (
          <View style={styles.card}>
            <Text style={type.caption}>AT {tx.effective_name.toUpperCase()} · LAST 12 MONTHS</Text>
            <View style={styles.statsRow}>
              <Stat label="Visits" value={String(stats.count)} />
              <Stat money label="Spent" value={formatCurrency(stats.total)} />
              <Stat money label="Average" value={formatCurrency(stats.average)} />
            </View>
            {onFilterMerchant && !onOpenMerchant ? (
              <Pressable
                onPress={() => onFilterMerchant(tx.effective_name)}
                accessibilityRole="button"
                style={({ pressed }) => [styles.linkRow, pressed && { opacity: 0.6 }]}>
                <Text style={styles.link}>See all from {tx.effective_name} ›</Text>
              </Pressable>
            ) : null}
          </View>
        ) : null}

        {onOpenMerchant || onOpenCategory ? (
          <View style={[styles.card, styles.moreCard]}>
            {onOpenMerchant ? (
              <MoreRow label="More from this merchant" detail={tx.effective_name}
                last={!onOpenCategory} onPress={() => onOpenMerchant(tx.effective_name)} />
            ) : null}
            {onOpenCategory ? (
              <MoreRow label="More in this category" detail={tx.effective_category}
                last onPress={() => onOpenCategory(tx.effective_category)} />
            ) : null}
          </View>
        ) : null}
      </ScrollView>
    </View>
  );
}

function MoreRow({ label, detail, last, onPress }: {
  label: string; detail: string; last: boolean; onPress(): void;
}) {
  const { type } = useTheme();
  const styles = useStyles();
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={`${label}, ${detail}`}
      style={({ pressed }) => [styles.moreRow, !last && styles.fieldDivider, pressed && { opacity: 0.6 }]}>
      <View style={styles.moreText}>
        <Text style={type.body}>{label}</Text>
        <Text style={type.small} numberOfLines={1}>{detail}</Text>
      </View>
      <Text style={styles.link}>›</Text>
    </Pressable>
  );
}

function Field({ label, value, sub, action, onAction, mono, last }: {
  label: string; value: string; sub?: string; action?: string; onAction?(): void; mono?: boolean; last?: boolean;
}) {
  const { type } = useTheme();
  const styles = useStyles();
  return (
    <View style={[styles.field, !last && styles.fieldDivider]}>
      <Text style={type.small}>{label}</Text>
      <Text style={[type.body, mono && styles.mono]} selectable>{value}</Text>
      {sub ? <Text style={[type.small, { marginTop: 2 }]}>{sub}</Text> : null}
      {action && onAction ? (
        <Pressable onPress={onAction} hitSlop={8} accessibilityRole="button">
          <Text style={[styles.link, { marginTop: space(1) }]}>{action} ›</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

function Stat({ label, value, money = false }: { label: string; value: string; money?: boolean }) {
  const { type } = useTheme();
  const styles = useStyles();
  return (
    <View style={{ flex: 1 }}>
      <Text style={type.small}>{label}</Text>
      {money ? (
        <MaskedText style={styles.statValue}>{value}</MaskedText>
      ) : (
        <Text style={styles.statValue}>{value}</Text>
      )}
    </View>
  );
}

const useStyles = makeStyles(({ colors, type }) => ({
  sheet: { flex: 1, backgroundColor: colors.bg },
  topBar: {
    alignItems: 'flex-end',
    paddingHorizontal: layout.screenPad,
    paddingTop: space(2),
    paddingBottom: space(1),
  },
  grabber: {
    alignSelf: 'center',
    width: 36,
    height: 5,
    borderRadius: 3,
    backgroundColor: colors.border,
    marginBottom: space(1),
  },
  done: { color: colors.accent, fontSize: 16, fontWeight: '600' },
  content: {
    alignItems: 'center',
    paddingHorizontal: layout.screenPad,
    paddingBottom: space(10),
  },
  glyph: {
    width: 56,
    height: 56,
    borderRadius: 28,
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: space(2),
  },
  glyphEmoji: { fontSize: 26 },
  glyphInitial: { fontSize: 22, fontWeight: '700' },
  merchant: { ...type.h2, marginTop: space(3), textAlign: 'center' },
  amount: {
    fontSize: 34,
    fontWeight: '700',
    fontVariant: ['tabular-nums'],
    marginTop: space(1),
  },
  flags: { flexDirection: 'row', gap: space(2), marginTop: space(2), marginBottom: space(4) },
  card: {
    alignSelf: 'stretch',
    backgroundColor: colors.surface,
    borderRadius: radius.lg,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    padding: layout.cardPad,
    marginBottom: space(3),
  },
  field: { paddingVertical: space(2.5) },
  fieldDivider: { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.borderSubtle },
  mono: { fontFamily: 'Menlo', fontSize: 13, color: colors.textMuted },
  statsRow: { flexDirection: 'row', marginTop: space(3) },
  statValue: { fontSize: 17, fontWeight: '600', color: colors.text, fontVariant: ['tabular-nums'], marginTop: 2 },
  linkRow: { marginTop: space(3) },
  moreCard: { paddingVertical: 0 },
  moreRow: { flexDirection: 'row', alignItems: 'center', minHeight: layout.minTouch, paddingVertical: space(2.5) },
  moreText: { flex: 1, minWidth: 0, marginRight: space(3) },
  link: { color: colors.link, fontSize: 14, fontWeight: '600' },
}));
