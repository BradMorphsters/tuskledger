/** Pieces shared by Performance, Tax watch and Research. */
import type { ReactNode } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import Card from '../components/Card';
import MaskedText from '../components/MaskedText';
import MoneyText from '../components/MoneyText';
import SkeletonBlock from '../components/SkeletonBlock';
import { taxLine } from '../docs/summaries';
import { useDoc } from '../docs/store';
import type { InvestmentsDoc } from '../docs/types';
import { useAppNavigation } from '../navigation/types';
import { useMask } from '../privacy';
import { localToday } from '../spending/months';
import { formatCurrency, formatCurrencyWhole, formatDate, layout, makeStyles, space, useTheme } from '../theme';
import { dateLabel } from '../wealth/math';
import { daysText, watchFor, watchHeadline } from './view';

/** Tappable title and summary with a chevron. The summary is masked. */
export function LinkRow({
  label,
  summary,
  onPress,
  first = true,
}: {
  label: string;
  summary: string;
  onPress(): void;
  first?: boolean;
}) {
  const { type } = useTheme();
  const styles = useStyles();
  const { say } = useMask();
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={`${label}. ${say(summary)}`}
      style={({ pressed }) => [styles.row, !first && styles.divider, pressed && styles.pressed]}>
      <View style={styles.text}>
        <Text style={type.body}>{label}</Text>
        <MaskedText style={type.small}>{summary}</MaskedText>
      </View>
      <Text style={styles.chevron}>›</Text>
    </Pressable>
  );
}

/** Label on the left, signed money on the right. */
export function MoneyRow({
  label,
  note,
  value,
  strong = false,
  signed = true,
  first = false,
}: {
  label: string;
  note?: string;
  value: number;
  strong?: boolean;
  /** Coloured and signed by its sign; otherwise plain. */
  signed?: boolean;
  first?: boolean;
}) {
  const { type } = useTheme();
  const styles = useStyles();
  const { say } = useMask();
  // Zero is neither good nor bad news.
  const tone = signed && Math.abs(value) >= 0.005;
  const spoken = `${tone ? (value < 0 ? 'minus ' : 'plus ') : ''}${say(formatCurrency(Math.abs(value)))}`;
  return (
    <View
      accessible
      accessibilityLabel={`${label}${note ? `, ${note}` : ''}, ${spoken}`}
      style={[styles.row, !first && styles.divider]}>
      <View style={styles.text}>
        <Text style={strong ? type.h2 : [type.body, styles.muted]}>{label}</Text>
        {note ? <Text style={type.small}>{note}</Text> : null}
      </View>
      <MoneyText
        value={value}
        signed={tone}
        tone={tone ? 'auto' : 'neutral'}
        size={strong ? 'title' : 'body'}
      />
    </View>
  );
}

export function Note({ children }: { children: string }) {
  const { type } = useTheme();
  return <MaskedText style={[type.small, { marginTop: space(2) }]}>{children}</MaskedText>;
}

const fmt = { money: formatCurrencyWhole, day: formatDate };

export const taxSummary = (d: InvestmentsDoc) => taxLine(d, fmt, localToday());

/** Investments → Performance. Absent until the laptop has sent the document. */
export function PerformanceLink() {
  const { data } = useDoc('investments');
  const navigation = useAppNavigation();
  if (!data) return null;
  return (
    <Card padded={false} style={{ marginTop: space(5) }}>
      <LinkRow
        label="Performance"
        summary="Value over time and gain by account"
        onPress={() => {
          if (navigation.isFocused()) navigation.push('Performance');
        }}
      />
    </Card>
  );
}

/** Holding → Tax watch, only while a wash-sale window is open for it. */
export function TaxWatchLink({ ticker }: { ticker: string }) {
  const { data } = useDoc('investments');
  const navigation = useAppNavigation();
  const items = watchFor(data?.tax, ticker, localToday());
  if (items.length === 0) return null;
  return (
    <Card padded={false} style={{ marginTop: space(5) }}>
      <LinkRow
        label="Tax watch"
        summary={items.map((w) => `${watchHeadline(w, dateLabel)} · ${daysText(w.daysLeft)}`).join('\n')}
        onPress={() => {
          if (navigation.isFocused()) navigation.push('TaxWatch');
        }}
      />
    </Card>
  );
}

/** Placeholder: an optional headline and chart, then cards of rows. */
export function InvestingSkeleton({ hero = false, rows }: { hero?: boolean; rows: number[] }) {
  return (
    <View accessible accessibilityLabel="Loading">
      <SkeletonBlock width={110} height={12} />
      {hero ? (
        <>
          <SkeletonBlock width={210} height={38} style={{ marginTop: space(4) }} />
          <SkeletonBlock width={180} height={24} style={{ marginTop: space(2) }} />
          <SkeletonBlock height={240} radius={layout.cardRadius} style={{ marginTop: space(6) }} />
        </>
      ) : null}
      {rows.map((n, i) => (
        <SkeletonCard key={i}>
          {Array.from({ length: n }, (_, r) => (
            <View key={r} style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
              <SkeletonBlock width="45%" height={18} />
              <SkeletonBlock width="25%" height={18} />
            </View>
          ))}
        </SkeletonCard>
      ))}
    </View>
  );
}

function SkeletonCard({ children }: { children: ReactNode }) {
  return (
    <Card style={{ marginTop: space(8) }}>
      <View style={{ gap: space(6) }}>{children}</View>
    </Card>
  );
}

const useStyles = makeStyles(({ colors }) => ({
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: layout.minTouch + 4,
    paddingHorizontal: layout.cardPad,
    paddingVertical: space(2.5),
  },
  divider: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border },
  pressed: { opacity: 0.6 },
  text: { flex: 1, minWidth: 0, paddingRight: space(3) },
  muted: { color: colors.textMuted },
  chevron: { fontSize: 20, color: colors.textFaint },
}));
