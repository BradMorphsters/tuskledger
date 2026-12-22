/**
 * Month-to-date spending against the usual by the same day. Hidden until
 * two earlier months exist to compare with (see db/pace.ts).
 *
 * Counts purchases before refunds, like the laptop's tile, so it can be
 * higher than "Spending" in the month card. The wording has to say so.
 */
import { memo } from 'react';
import { Text, View } from 'react-native';
import Chip from '../components/Chip';
import MaskedText from '../components/MaskedText';
import MoneyText from '../components/MoneyText';
import PaceChart from '../components/PaceChart';
import SectionHeader from '../components/SectionHeader';
import type { SpendingPace } from '../db/queries';
import { useMask } from '../privacy';
import { formatCurrencyWhole, makeStyles, space, useTheme } from '../theme';
import { TapCard } from './parts';

function PaceCard({ pace, onOpen }: { pace: SpendingPace | null; onOpen: () => void }) {
  const { colors, type } = useTheme();
  const styles = useStyles();
  const { say } = useMask();
  if (!pace) return null;

  const under = pace.delta <= 0;
  const pct = pace.pct != null ? ` (${Math.round(Math.abs(pace.pct))}%)` : '';
  const verdict = `${formatCurrencyWhole(Math.abs(pace.delta))}${pct} ${under ? 'under' : 'over'} usual`;
  const heading = pace.projected != null ? `${formatCurrencyWhole(pace.projected)} by month end at this pace` : null;

  return (
    <>
      <SectionHeader
        label="Spending pace"
        right={<Text style={type.small}>vs {pace.baselineWindow}-month average</Text>}
      />
      <TapCard
        summary={say(
          `Purchases of ${formatCurrencyWhole(pace.mtdTotal)} so far this month, before refunds, ${verdict} by day ${pace.today}.` +
            (heading ? ` ${heading}.` : ''),
        )}
        hint="Opens Spending"
        onPress={onOpen}>
        <View style={styles.header}>
          <View style={styles.col}>
            <Text style={type.caption}>Purchases</Text>
            <MoneyText value={pace.mtdTotal} size="display" whole style={{ marginTop: space(1) }} />
          </View>
          <View style={[styles.col, styles.right]}>
            <Text style={type.caption}>Usual by day {pace.today}</Text>
            <MoneyText value={pace.baselineToDate} size="display" tone="muted" whole style={{ marginTop: space(1) }} />
          </View>
        </View>
        <Chip
          label={`${under ? '▼' : '▲'} ${verdict}`}
          tone={under ? 'income' : 'expense'}
          small
          money
          style={{ marginTop: space(2) }}
        />
        <PaceChart
          points={pace.points}
          color={under ? colors.income : colors.expense}
          style={{ marginTop: space(3) }}
        />
        {heading && (
          <MaskedText style={[type.small, { marginTop: space(3) }]}>
            {heading} · usually {formatCurrencyWhole(pace.baselineFull)}
          </MaskedText>
        )}
        <Text style={[type.small, { marginTop: space(heading ? 1 : 3) }]}>Refunds aren't subtracted here.</Text>
      </TapCard>
    </>
  );
}

export default memo(PaceCard);

const useStyles = makeStyles(() => ({
  header: { flexDirection: 'row', gap: space(3) },
  col: { flex: 1, minWidth: 0 },
  right: { alignItems: 'flex-end' },
}));
