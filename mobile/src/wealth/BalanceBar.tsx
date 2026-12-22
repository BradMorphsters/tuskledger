/** What you own against what you owe, as one bar. */
import { Text, View } from 'react-native';
import Card from '../components/Card';
import MaskedText from '../components/MaskedText';
import MoneyText from '../components/MoneyText';
import SectionHeader from '../components/SectionHeader';
import { useMask } from '../privacy';
import { formatCurrencyWhole, makeStyles, space, useTheme } from '../theme';
import { leverage, percent } from './math';

export default function BalanceBar({ assets, liabilities }: { assets: number; liabilities: number }) {
  const { colors, type } = useTheme();
  const styles = useStyles();
  const { say } = useMask();
  const parts = leverage(assets, liabilities);
  if (!parts) return null;
  const { assetPart, debtPart, debtToAssets } = parts;
  const note =
    debtPart === 0
      ? 'Nothing owed'
      : debtToAssets == null
        ? null
        : `You owe ${percent(debtToAssets)} of what you own`;

  return (
    <>
      <SectionHeader label="Own and owe" />
      <Card>
        <View
          accessible
          accessibilityLabel={say(
            `Assets ${formatCurrencyWhole(assets)}, liabilities ${formatCurrencyWhole(liabilities)}${note ? `. ${note}` : ''}`,
          )}>
          <View style={styles.totals}>
            <View style={styles.side}>
              <View style={styles.key}>
                <View style={[styles.dot, { backgroundColor: colors.income }]} />
                <Text style={type.small}>Assets</Text>
              </View>
              <MoneyText value={assets} size="title" whole />
            </View>
            <View style={[styles.side, styles.right]}>
              <View style={styles.key}>
                <View style={[styles.dot, { backgroundColor: colors.expense }]} />
                <Text style={type.small}>Liabilities</Text>
              </View>
              <MoneyText value={liabilities} size="title" whole />
            </View>
          </View>
          <View style={styles.bar}>
            {assetPart > 0 && (
              <View style={[styles.part, { flexGrow: assetPart, backgroundColor: colors.income }]} />
            )}
            {debtPart > 0 && (
              <View style={[styles.part, { flexGrow: debtPart, backgroundColor: colors.expense }]} />
            )}
          </View>
          {note ? <MaskedText style={[type.small, styles.note]}>{note}</MaskedText> : null}
        </View>
      </Card>
    </>
  );
}

const useStyles = makeStyles(() => ({
  totals: { flexDirection: 'row', justifyContent: 'space-between', gap: space(3) },
  side: { flexShrink: 1, minWidth: 0, gap: 2 },
  right: { alignItems: 'flex-end' },
  key: { flexDirection: 'row', alignItems: 'center', gap: space(1.5) },
  dot: { width: 8, height: 8, borderRadius: 4 },
  bar: { flexDirection: 'row', height: 12, gap: 2, marginTop: space(3) },
  // A sliver stays visible however lopsided the two sides are.
  part: { flexBasis: 0, minWidth: 4, borderRadius: 3 },
  note: { marginTop: space(2.5) },
}));
