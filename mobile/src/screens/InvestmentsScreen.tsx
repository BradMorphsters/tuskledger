/**
 * Investments — pushed from Wealth: portfolio value, allocation by asset
 * class or account, and every holding. A security held in several accounts
 * is one row; Holding splits it back up.
 *
 * The total is investmentsRollup(), including its LOAD-BEARING fold-in of
 * investment accounts that report a balance but no positions.
 */
import { useCallback, useMemo, useState } from 'react';
import { FlatList, RefreshControl, Text, View } from 'react-native';
import Animated, { FadeInDown } from 'react-native-reanimated';
import Card from '../components/Card';
import Chip from '../components/Chip';
import MaskedText from '../components/MaskedText';
import MoneyText from '../components/MoneyText';
import Screen from '../components/Screen';
import SectionHeader from '../components/SectionHeader';
import { type Portfolio, portfolio } from '../db/wealthQueries';
import { PerformanceLink } from '../investing/parts';
import { useWealthNavigation } from '../navigation/types';
import { useSyncStore } from '../sync/manager';
import { refreshWithHaptic } from '../sync/refresh';
import { formatCurrencyWhole, layout, makeStyles, motion, space, useTheme } from '../theme';
import Allocation from '../wealth/Allocation';
import GainLine from '../wealth/GainLine';
import {
  BALANCE_ONLY,
  concentration,
  percent,
  portfolioGain,
  type Position,
  type SortKey,
  sortPositions,
} from '../wealth/math';
import NothingYet from '../wealth/NothingYet';
import PositionRow from '../wealth/PositionRow';
import Segmented from '../wealth/Segmented';
import { InvestmentsSkeleton } from '../wealth/Skeletons';
import { useMirror } from '../wealth/useMirror';

const NONE: Position[] = [];

export default function InvestmentsScreen() {
  const { colors } = useTheme();
  const styles = useStyles();
  const { data, failed } = useMirror(portfolio);
  const status = useSyncStore((s) => s.status);
  const navigation = useWealthNavigation();
  const [wantedSort, setSort] = useState<SortKey>('value');

  const positions = data?.positions ?? NONE;
  const canSortByGain = positions.some((p) => p.gainPct != null);
  const sort = wantedSort === 'gain' && !canSortByGain ? 'value' : wantedSort;
  const rows = useMemo(() => sortPositions(positions, sort), [positions, sort]);
  const total = data?.rollup.total_value ?? 0;
  const empty = !data || (total === 0 && positions.length === 0);

  const openHolding = useCallback(
    (holdingId: number) => {
      if (navigation.isFocused()) navigation.push('Holding', { holdingId });
    },
    [navigation],
  );

  return (
    <Screen title="Investments" scroll={false}>
      {!data && !failed ? (
        <InvestmentsSkeleton />
      ) : (
        <FlatList
          data={rows}
          keyExtractor={(p) => String(p.id)}
          renderItem={({ item, index }) => (
            <View style={[styles.face, index === 0 && styles.faceTop]}>
              <PositionRow
                position={item}
                total={total}
                first={index === 0}
                onOpen={openHolding}
              />
            </View>
          )}
          // An element, not a component: a new component type per render
          // would remount the donut and drop its selection.
          ListHeaderComponent={
            empty ? (
              <NothingYet what="investments" failed={failed} />
            ) : (
              <Header
                portfolio={data}
                sort={sort}
                onSort={setSort}
                canSortByGain={canSortByGain}
              />
            )
          }
          ListFooterComponent={
            <View style={rows.length > 0 ? styles.faceBottom : { height: space(8) }} />
          }
          contentContainerStyle={styles.content}
          refreshControl={
            <RefreshControl
              refreshing={status === 'syncing'}
              onRefresh={refreshWithHaptic}
              tintColor={colors.textMuted}
            />
          }
        />
      )}
    </Screen>
  );
}

const VIEWS = [
  { key: 'class', label: 'By asset class' },
  { key: 'account', label: 'By account' },
] as const;

function Header({
  portfolio: { rollup, positions, byClass, byAccount },
  sort,
  onSort,
  canSortByGain,
}: {
  portfolio: Portfolio;
  sort: SortKey;
  onSort(key: SortKey): void;
  canSortByGain: boolean;
}) {
  const { type } = useTheme();
  const styles = useStyles();
  const [view, setView] = useState<'class' | 'account'>('class');
  const total = rollup.total_value;
  const slices = view === 'class' ? byClass : byAccount;
  const top3 = concentration(positions, total);
  const balanceOnly = byClass.some((s) => s.key === BALANCE_ONLY);

  return (
    <>
      <Animated.View entering={FadeInDown.duration(motion.slow)} style={styles.hero}>
        <Text style={type.caption}>Portfolio value</Text>
        <MoneyText value={total} size="hero" whole style={{ marginTop: space(1) }} />
        <GainLine gain={portfolioGain(positions, total)} />
        {rollup.cash_value > 0 ? (
          <MaskedText style={[type.small, { marginTop: space(2) }]}>
            {`Includes ${formatCurrencyWhole(rollup.cash_value)} in cash`}
          </MaskedText>
        ) : null}
      </Animated.View>

      <PerformanceLink />

      {slices.length > 0 && (
        <>
          <SectionHeader label="Allocation" />
          <Card>
            <Segmented options={VIEWS} value={view} onChange={setView} style={styles.toggle} />
            <Allocation key={view} slices={slices} by={view} />
            {view === 'class' && balanceOnly ? (
              <Text style={[type.small, styles.note]}>
                {`"${BALANCE_ONLY}" covers accounts that report a total but not what they hold.`}
              </Text>
            ) : null}
          </Card>
        </>
      )}

      <SectionHeader
        label="Holdings"
        right={positions.length > 0 ? <Text style={type.small}>{positions.length}</Text> : undefined}
      />
      {positions.length === 0 ? (
        <Card>
          <Text style={type.small}>
            Your investment accounts report a balance but no individual holdings.
          </Text>
        </Card>
      ) : (
        <>
          {top3 == null ? null : (
            <MaskedText style={[type.small, { marginBottom: space(3) }]}>
              {`Your top 3 holdings are ${percent(top3)} of the portfolio.`}
            </MaskedText>
          )}
          {positions.length > 1 && (
            <View style={styles.sort}>
              <Chip label="Value" selected={sort === 'value'} onPress={() => onSort('value')} />
              {canSortByGain && (
                <Chip label="Gain %" selected={sort === 'gain'} onPress={() => onSort('gain')} />
              )}
              <Chip label="Name" selected={sort === 'name'} onPress={() => onSort('name')} />
            </View>
          )}
        </>
      )}
    </>
  );
}

// The list virtualises its rows, so the card around them is drawn in
// pieces: sides on every row, rounded corners on the first and the footer.
const useStyles = makeStyles(({ colors }) => ({
  content: { paddingHorizontal: layout.screenPad, paddingTop: space(2) },
  hero: { paddingTop: space(2) },
  toggle: { marginBottom: space(4) },
  note: { marginTop: space(3) },
  sort: { flexDirection: 'row', flexWrap: 'wrap', gap: space(2), marginBottom: space(3) },
  face: {
    backgroundColor: colors.surface,
    borderColor: colors.borderSubtle,
    borderLeftWidth: 1,
    borderRightWidth: 1,
  },
  faceTop: {
    borderTopWidth: 1,
    borderTopLeftRadius: layout.cardRadius,
    borderTopRightRadius: layout.cardRadius,
  },
  faceBottom: {
    height: layout.cardRadius,
    backgroundColor: colors.surface,
    borderColor: colors.borderSubtle,
    borderWidth: 1,
    borderTopWidth: 0,
    borderBottomLeftRadius: layout.cardRadius,
    borderBottomRightRadius: layout.cardRadius,
    marginBottom: space(8),
  },
}));
