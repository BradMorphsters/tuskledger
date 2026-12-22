/** Investments summary on the Wealth tab: value, allocation, top holdings. */
import { Pressable, StyleSheet, Text, View } from 'react-native';
import Card from '../components/Card';
import MaskedText from '../components/MaskedText';
import MoneyText from '../components/MoneyText';
import SectionHeader from '../components/SectionHeader';
import type { Portfolio } from '../db/wealthQueries';
import { layout, makeStyles, space, useTheme } from '../theme';
import Allocation from './Allocation';
import GainLine from './GainLine';
import { concentration, percent, portfolioGain } from './math';
import PositionRow from './PositionRow';

const TOP = 5;

interface Props {
  portfolio: Portfolio;
  onOpenAll(): void;
  onOpenHolding(holdingId: number): void;
}

export default function InvestmentsCard({ portfolio, onOpenAll, onOpenHolding }: Props) {
  const { type } = useTheme();
  const styles = useStyles();
  const { rollup, positions, byClass } = portfolio;
  const total = rollup.total_value;
  if (total === 0 && positions.length === 0) return null;
  const top3 = concentration(positions, total);
  const more = positions.length > 0 ? 'All holdings' : 'Investment details';

  return (
    <>
      <SectionHeader label="Investments" />
      <Card padded={false}>
        <View style={styles.pad}>
          <MoneyText value={total} size="display" whole />
          <GainLine gain={portfolioGain(positions, total)} />
          {byClass.length > 0 && (
            <View style={{ marginTop: space(4) }}>
              <Allocation slices={byClass} by="class" compact />
            </View>
          )}
        </View>
        {positions.length > 0 && (
          <View style={styles.section}>
            {positions.slice(0, TOP).map((p, i) => (
              <PositionRow
                key={p.id}
                position={p}
                total={total}
                first={i === 0}
                onOpen={onOpenHolding}
              />
            ))}
          </View>
        )}
        {top3 == null ? null : (
          <MaskedText style={[type.small, styles.note]}>
            {`Your top 3 holdings are ${percent(top3)} of the portfolio.`}
          </MaskedText>
        )}
        <Pressable
          onPress={onOpenAll}
          accessibilityRole="button"
          accessibilityLabel={more}
          style={({ pressed }) => [styles.section, styles.all, pressed && { opacity: 0.6 }]}>
          <Text style={styles.allText}>{more}</Text>
          <Text style={styles.allText}>›</Text>
        </Pressable>
      </Card>
    </>
  );
}

const useStyles = makeStyles(({ colors }) => ({
  pad: { padding: layout.cardPad },
  section: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border },
  note: { paddingHorizontal: layout.cardPad, paddingBottom: space(3) },
  all: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    minHeight: layout.minTouch + 4,
    paddingHorizontal: layout.cardPad,
  },
  allText: { fontSize: 15, fontWeight: '600', color: colors.accent },
}));
