/** Top merchants for a month, as tappable rows in a card. */
import { Pressable, StyleSheet, Text, View } from 'react-native';
import Card from '../components/Card';
import MoneyText from '../components/MoneyText';
import type { MerchantAmount } from '../db/spendingQueries';
import { useMask } from '../privacy';
import { formatCurrency, layout, makeStyles, space, useTheme } from '../theme';
import CategoryBadge from './CategoryBadge';

interface Props {
  merchants: MerchantAmount[];
  onOpen(merchant: string): void;
  /** What one row of the count is: 'purchase', 'deposit'. */
  noun?: string;
}

export default function MerchantList({ merchants, onOpen, noun = 'purchase' }: Props) {
  const { type } = useTheme();
  const styles = useStyles();
  const { say } = useMask();
  return (
    <Card padded={false}>
      {merchants.map((m, i) => {
        const visits = `${m.cnt} ${noun}${m.cnt === 1 ? '' : 's'}`;
        return (
          <Pressable
            key={m.merchant}
            onPress={() => onOpen(m.merchant)}
            accessibilityRole="button"
            accessibilityLabel={`${m.merchant}, ${say(formatCurrency(m.amount))}, ${visits}`}
            style={({ pressed }) => [styles.row, i > 0 && styles.divider, pressed && { opacity: 0.6 }]}>
            <CategoryBadge category={m.category} size={36} />
            <View style={styles.name}>
              <Text style={type.body} numberOfLines={1}>{m.merchant}</Text>
              <Text style={type.small}>{visits}</Text>
            </View>
            <MoneyText value={m.amount} style={styles.amount} />
            <Text style={styles.chevron} allowFontScaling={false}>›</Text>
          </Pressable>
        );
      })}
    </Card>
  );
}

const useStyles = makeStyles(({ colors }) => ({
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: layout.minTouch + 12,
    paddingHorizontal: layout.cardPad,
    paddingVertical: space(2),
  },
  divider: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.borderSubtle },
  name: { flex: 1, minWidth: 0, marginRight: space(3) },
  amount: { fontWeight: '600', textAlign: 'right' },
  chevron: { width: space(4), fontSize: 17, color: colors.textFaint, textAlign: 'right' },
}));
