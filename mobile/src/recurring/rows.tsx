/**
 * The rows, lists and notes that Recurring, Cash flow and Paychecks share.
 * Everything that may hold a figure is masked here.
 */
import { type ReactNode, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import Card from '../components/Card';
import MaskedText from '../components/MaskedText';
import MoneyText from '../components/MoneyText';
import { useMask } from '../privacy';
import { layout, makeStyles, space, useTheme } from '../theme';

interface RowProps {
  title: string;
  /** Lines under the title; may hold money. */
  sub?: string | null;
  note?: string | null;
  amount: number;
  tone?: 'neutral' | 'income' | 'muted';
  signed?: boolean;
  /** Under the amount; may hold money. */
  side?: string | null;
  /** The whole row in words; masked before it is spoken. */
  spoken: string;
  leading?: ReactNode;
  first?: boolean;
  onPress?: () => void;
  hint?: string;
}

export function Row({
  title, sub, note, amount, tone = 'neutral', signed, side, spoken, leading, first = false, onPress, hint,
}: RowProps) {
  const { type } = useTheme();
  const styles = useStyles();
  const { say } = useMask();
  const body = (
    <>
      {leading}
      <View style={styles.text}>
        <Text style={type.body} numberOfLines={2}>{title}</Text>
        {sub ? <MaskedText style={type.small}>{sub}</MaskedText> : null}
        {note ? <MaskedText style={[type.small, styles.note]}>{note}</MaskedText> : null}
      </View>
      <View style={styles.right}>
        <MoneyText value={amount} tone={tone} signed={signed} style={styles.amount} />
        {side ? <MaskedText style={[type.small, styles.side]}>{side}</MaskedText> : null}
      </View>
    </>
  );
  const row = [styles.row, !first && styles.divider];
  if (!onPress) {
    return <View style={row} accessible accessibilityLabel={say(spoken)}>{body}</View>;
  }
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={say(spoken)}
      accessibilityHint={hint}
      style={({ pressed }) => [row, pressed && styles.pressed]}>
      {body}
      <Text style={styles.chevron} allowFontScaling={false}>›</Text>
    </Pressable>
  );
}

/** A card of rows that shows the first few until asked for the rest. */
export function RowList<T>({ items, limit, render }: {
  items: readonly T[];
  limit: number;
  render(item: T, first: boolean): ReactNode;
}) {
  const [all, setAll] = useState(false);
  // Hiding a single row would only swap it for a button.
  const cut = items.length > limit + 1;
  const shown = all || !cut ? items : items.slice(0, limit);
  return (
    <Card padded={false}>
      {shown.map((item, i) => render(item, i === 0))}
      {cut ? (
        <Fold
          label={all ? 'Show fewer' : `Show all ${items.length}`}
          expanded={all}
          onToggle={() => setAll(!all)}
        />
      ) : null}
    </Card>
  );
}

/** Full-width text button that unfolds something. */
export function Fold({ label, expanded, onToggle, top = true }: {
  label: string;
  expanded: boolean;
  onToggle(): void;
  top?: boolean;
}) {
  const styles = useStyles();
  return (
    <Pressable
      onPress={onToggle}
      accessibilityRole="button"
      accessibilityState={{ expanded }}
      style={({ pressed }) => [styles.fold, top && styles.divider, pressed && styles.pressed]}>
      <MaskedText style={styles.foldText}>{label}</MaskedText>
    </Pressable>
  );
}

/** Figures side by side, wrapping when large type needs the room. */
export function Stats({ items }: {
  items: {
    label: string;
    value: number;
    tone?: 'neutral' | 'income' | 'auto';
    signed?: boolean;
    detail?: string | null;
  }[];
}) {
  const { type } = useTheme();
  const styles = useStyles();
  return (
    <View style={styles.stats}>
      {items.map((s) => (
        <View key={s.label} style={styles.stat} accessible>
          <Text style={type.small}>{s.label}</Text>
          <MoneyText value={s.value} size="title" whole tone={s.tone} signed={s.signed} />
          {s.detail ? <MaskedText style={type.small}>{s.detail}</MaskedText> : null}
        </View>
      ))}
    </View>
  );
}

const useStyles = makeStyles(({ colors, type }) => ({
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: layout.minTouch + 12,
    paddingHorizontal: layout.cardPad,
    paddingVertical: space(2.5),
  },
  divider: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.borderSubtle },
  pressed: { opacity: 0.6 },
  text: { flex: 1, minWidth: 0, marginRight: space(3), gap: 2 },
  note: { color: colors.warning },
  right: { alignItems: 'flex-end', maxWidth: '50%', gap: 2 },
  amount: { fontWeight: '600', textAlign: 'right' },
  side: { textAlign: 'right', fontVariant: ['tabular-nums'] },
  chevron: { width: space(4), fontSize: 17, color: colors.textFaint, textAlign: 'right' },
  fold: {
    minHeight: layout.minTouch,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: layout.cardPad,
    paddingVertical: space(2),
  },
  foldText: { ...type.small, color: colors.accent, fontWeight: '600', textAlign: 'center' },
  stats: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: space(3),
    marginTop: space(4),
    paddingTop: space(3),
    borderTopWidth: 1,
    borderTopColor: colors.borderSubtle,
  },
  stat: { flexGrow: 1, minWidth: '28%', gap: 2 },
}));
