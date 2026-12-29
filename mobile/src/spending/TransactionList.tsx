/**
 * Virtualised transactions grouped by day with sticky headings, used by
 * the Transactions, Category and Merchant screens. Anything above the rows
 * goes in `header` and scrolls with them.
 */
import { memo, type ReactElement, useCallback, useEffect, useRef } from 'react';
import { RefreshControl, SectionList, StyleSheet, Text, View } from 'react-native';
import MaskedText from '../components/MaskedText';
import SkeletonBlock from '../components/SkeletonBlock';
import TransactionRow from '../components/TransactionRow';
import type { TransactionRow as Tx } from '../db/queries';
import { useSyncStore } from '../sync/manager';
import { refreshWithHaptic } from '../sync/refresh';
import { formatDayLabel, formatDelta, layout, makeStyles, space, useTheme } from '../theme';
import type { TxSection } from './usePagedTransactions';

interface Props {
  sections: TxSection[];
  /** Draw placeholder rows instead of `empty`. */
  loading: boolean;
  onEndReached(): void;
  onSelect(tx: Tx): void;
  showAccount?: boolean;
  header?: ReactElement | null;
  empty: ReactElement;
  /** Back to the top whenever this changes (new filters, new rows). */
  topKey?: string;
}

export default function TransactionList({
  sections, loading, onEndReached, onSelect, showAccount = true, header, empty, topKey,
}: Props) {
  const { colors } = useTheme();
  const syncing = useSyncStore((s) => s.status === 'syncing');
  const list = useRef<SectionList<Tx, TxSection>>(null);
  useEffect(() => {
    // Not scrollToLocation: that throws on an empty list.
    list.current?.getScrollResponder()?.scrollTo({ y: 0, animated: false });
  }, [topKey]);
  const renderItem = useCallback(
    ({ item }: { item: Tx }) => <Row tx={item} showAccount={showAccount} onSelect={onSelect} />,
    [showAccount, onSelect],
  );
  return (
    <SectionList
      ref={list}
      sections={sections}
      keyExtractor={keyOf}
      renderItem={renderItem}
      renderSectionHeader={renderDay}
      ItemSeparatorComponent={Separator}
      stickySectionHeadersEnabled
      onEndReached={onEndReached}
      onEndReachedThreshold={0.6}
      keyboardDismissMode="on-drag"
      keyboardShouldPersistTaps="handled"
      ListHeaderComponent={header ?? undefined}
      ListEmptyComponent={loading ? <RowsSkeleton /> : empty}
      contentContainerStyle={styles.content}
      refreshControl={
        <RefreshControl refreshing={syncing} onRefresh={refreshWithHaptic} tintColor={colors.textMuted} />
      }
    />
  );
}

const keyOf = (tx: Tx) => String(tx.id);
const renderDay = ({ section }: { section: TxSection }) => <DayHeading date={section.date} net={section.net} />;

const Row = memo(function Row({ tx, showAccount, onSelect }: {
  tx: Tx; showAccount: boolean; onSelect(tx: Tx): void;
}) {
  return (
    <View style={styles.pad}>
      <TransactionRow tx={tx} showAccount={showAccount} onPress={() => onSelect(tx)} />
    </View>
  );
});

function DayHeading({ date, net }: { date: string; net: number | null }) {
  const { type } = useTheme();
  const themed = useStyles();
  // Rows leave out the year, so an older day has to carry it.
  const thisYear = date.startsWith(String(new Date().getFullYear()));
  return (
    <View style={themed.day}>
      <Text style={type.caption} accessibilityRole="header">
        {formatDayLabel(date)}{thisYear ? '' : `, ${date.slice(0, 4)}`}
      </Text>
      {net == null ? null : <MaskedText style={themed.net}>{formatDelta(net)}</MaskedText>}
    </View>
  );
}

function Separator() {
  return <View style={useStyles().separator} />;
}

/** Same height and shape as TransactionRow. */
function RowsSkeleton() {
  return (
    <View style={styles.pad} accessible accessibilityLabel="Loading transactions">
      {[0, 1, 2, 3, 4, 5].map((i) => (
        <View key={i} style={styles.skeleton}>
          <SkeletonBlock width={38} height={38} radius={19} />
          <View style={styles.skeletonText}>
            <SkeletonBlock width="60%" height={15} />
            <SkeletonBlock width="40%" height={11} />
          </View>
          <SkeletonBlock width={64} height={15} />
        </View>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  content: { paddingBottom: space(8), flexGrow: 1 },
  pad: { paddingHorizontal: layout.screenPad },
  skeleton: { flexDirection: 'row', alignItems: 'center', gap: space(3), minHeight: layout.minTouch + 18 },
  skeletonText: { flex: 1, gap: space(1.5) },
});

const useStyles = makeStyles(({ colors }) => ({
  day: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: colors.bg,
    paddingHorizontal: layout.screenPad,
    paddingTop: space(3),
    paddingBottom: space(1.5),
  },
  net: { fontSize: 11, fontWeight: '600', color: colors.textFaint, fontVariant: ['tabular-nums'], letterSpacing: 0.5 },
  separator: {
    height: StyleSheet.hairlineWidth,
    backgroundColor: colors.borderSubtle,
    marginLeft: layout.screenPad + 38 + space(3), // the text edge, past the glyph
  },
}));
