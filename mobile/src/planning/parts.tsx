/** Small pieces shared by Loans, Loan, Goals and Retirement. */
import { StyleSheet, Text, View } from 'react-native';
import MaskedText from '../components/MaskedText';
import SkeletonBlock from '../components/SkeletonBlock';
import Card from '../components/Card';
import { useMask } from '../privacy';
import { layout, makeStyles, space, useTheme } from '../theme';

/** Label left, value right, read out as one. The value is masked. */
export function StatLine({
  label, value, note, first = false,
}: {
  label: string;
  value: string;
  /** Small print under the label. Masked too. */
  note?: string;
  first?: boolean;
}) {
  const { type } = useTheme();
  const styles = useStyles();
  const { say } = useMask();
  return (
    <View
      accessible
      accessibilityLabel={say(`${label}: ${value}${note ? `. ${note}` : ''}`)}
      style={[styles.line, !first && styles.divider]}>
      <View style={styles.label}>
        <Text style={type.body}>{label}</Text>
        {note ? <MaskedText style={type.small}>{note}</MaskedText> : null}
      </View>
      <MaskedText style={styles.value}>{value}</MaskedText>
    </View>
  );
}

/** A card of StatLines. Nulls are skipped, and with none left so is the card. */
export function StatCard({ lines }: { lines: ({ label: string; value: string; note?: string } | null)[] }) {
  const shown = lines.filter((l) => l !== null);
  if (shown.length === 0) return null;
  return (
    <Card padded={false}>
      {shown.map((l, i) => <StatLine key={l.label} {...l} first={i === 0} />)}
    </Card>
  );
}

/** Quiet explanation under a card. May hold figures. */
export function Note({ children }: { children: string }) {
  const { type } = useTheme();
  return <MaskedText style={[type.small, { marginTop: space(2) }]}>{children}</MaskedText>;
}

/** Placeholder with the shape of these screens: a headline, then cards. */
export function PlanningSkeleton({ cards, header = true }: { cards: number[]; header?: boolean }) {
  return (
    <View accessible accessibilityLabel="Loading">
      <SkeletonBlock width={110} height={12} />
      {header && (
        <>
          <SkeletonBlock width={90} height={12} style={{ marginTop: space(4) }} />
          <SkeletonBlock width={210} height={38} style={{ marginTop: space(2) }} />
          <SkeletonBlock width={220} height={16} style={{ marginTop: space(2) }} />
        </>
      )}
      {cards.map((height, i) => (
        <SkeletonBlock key={i} height={height} radius={layout.cardRadius} style={{ marginTop: space(6) }} />
      ))}
    </View>
  );
}

/** Coloured key for a chart line, dashed like the line it stands for. */
export function LineKey({ color, dashed = false }: { color: string; dashed?: boolean }) {
  return (
    <View style={{ flexDirection: 'row', width: 16, gap: 2 }}>
      {(dashed ? [0, 1, 2] : [0]).map((i) => (
        <View key={i} style={{ flex: 1, height: 3, borderRadius: 2, backgroundColor: color }} />
      ))}
    </View>
  );
}

const useStyles = makeStyles(({ colors, type }) => ({
  line: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space(3),
    minHeight: layout.minTouch,
    paddingHorizontal: layout.cardPad,
    paddingVertical: space(2.5),
  },
  divider: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border },
  label: { flex: 1, minWidth: 0 },
  value: {
    ...type.body,
    flexShrink: 1,
    maxWidth: '60%',
    fontWeight: '600',
    textAlign: 'right',
    fontVariant: ['tabular-nums'],
  },
}));
