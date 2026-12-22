/**
 * AccountRow — name + institution/mask on the left, balance right-aligned
 * in tabular-nums. A liability shows a minus while money is owed and a plus
 * when it is overpaid. Stale chip appears when the account hasn't synced in a week (the
 * caller decides; manual entries pass staleDays=null to suppress it).
 * `spark` draws a small balance trend before the figure; null keeps its
 * place empty so a list stays aligned, and leaving it out takes no room.
 * With onPress the row is tappable (Dashboard → that account's
 * transactions) and shows a chevron.
 */
import { Pressable, Text, useWindowDimensions, View } from 'react-native';
import { Spark } from '../charts';
import { monthYear } from '../format/dates';
import { useMask } from '../privacy';
import { formatCurrency, layout, makeStyles, space, useTheme } from '../theme';
import MaskedText from './MaskedText';

interface Props {
  name: string;
  mask?: string | null;
  institution?: string | null;
  balance: number;
  liability?: boolean;
  staleDays?: number | null;
  /** Closed accounts: shows "Closed <Mon YYYY>" instead of the balance. */
  closedAt?: string | null;
  spark?: readonly (number | null)[] | null;
  onPress?: () => void;
}

const SPARK_W = 40;
const SPARK_H = 20;
/** Past this text size the name needs the room more. */
const SPARK_MAX_FONT_SCALE = 1.3;

export default function AccountRow({
  name,
  mask,
  institution,
  balance,
  liability = false,
  staleDays,
  closedAt,
  spark,
  onPress,
}: Props) {
  const { colors, type } = useTheme();
  const styles = useStyles();
  const { say } = useMask();
  const { fontScale } = useWindowDimensions();
  const sparkSlot = spark !== undefined && fontScale <= SPARK_MAX_FONT_SCALE;
  const closed = closedAt !== undefined && closedAt !== null;
  const signed = liability ? -balance : balance;
  const sign = signed < 0 ? '−' : liability && signed > 0 ? '+' : '';
  const spokenSign =
    signed < 0 ? (liability ? 'owes ' : 'minus ') : liability && signed > 0 ? 'in credit by ' : '';
  return (
    <Pressable
      onPress={onPress}
      disabled={!onPress}
      accessibilityRole={onPress ? 'button' : undefined}
      accessibilityHint={onPress ? 'Shows this account’s transactions' : undefined}
      style={({ pressed }) => [styles.row, pressed && onPress ? { opacity: 0.6 } : null]}
      accessibilityLabel={`${name}${institution ? `, ${institution}` : ''}${mask ? `, ending ${mask}` : ''}, ${closed ? `closed ${monthYear(closedAt)}` : `${spokenSign}${say(formatCurrency(Math.abs(balance)))}`}${staleDays != null ? `, updated ${staleDays} days ago` : ''}`}>
      <View style={styles.left}>
        <Text style={type.body} numberOfLines={1}>
          {name}
        </Text>
        {(institution || mask || staleDays != null || closed) && (
          <View style={styles.metaRow}>
            {institution ? (
              <Text style={[type.small, styles.institution]} numberOfLines={1}>
                {institution}
              </Text>
            ) : null}
            {mask ? (
              <Text style={[type.small, styles.mask]}>····{mask}</Text>
            ) : null}
            {closed ? (
              <Text style={type.small}>{['Closed', monthYear(closedAt)].filter(Boolean).join(' ')}</Text>
            ) : null}
            {staleDays != null ? (
              <View style={styles.staleBadge}>
                <View style={styles.staleDot} />
                <Text style={styles.staleText}>updated {staleDays}d ago</Text>
              </View>
            ) : null}
          </View>
        )}
      </View>
      {sparkSlot ? (
        <View style={styles.spark}>
          {spark ? (
            // One neutral colour whatever the direction: a debt being paid
            // off falls too, and must not look like bad news.
            <Spark data={spark} width={SPARK_W} height={SPARK_H} color={colors.textFaint} decorative />
          ) : null}
        </View>
      ) : null}
      {closed ? (
        <Text style={[styles.balance, { color: colors.textFaint }]}>History</Text>
      ) : (
        <MaskedText
          style={[styles.balance, { color: colors.text }, sparkSlot && styles.balanceColumn]}
          numberOfLines={1}>
          {sign}
          {formatCurrency(Math.abs(balance))}
        </MaskedText>
      )}
      {onPress ? <Text style={styles.chevron}>›</Text> : null}
    </Pressable>
  );
}

const useStyles = makeStyles(({ colors }) => ({
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: layout.minTouch,
    paddingVertical: space(2),
  },
  left: {
    flex: 1,
    flexShrink: 1,
    minWidth: 0,
    paddingRight: space(3),
  },
  metaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    marginTop: 3,
    gap: space(2),
    flexWrap: 'wrap',
  },
  institution: { flexShrink: 1 },
  mask: {
    fontVariant: ['tabular-nums'],
  },
  chevron: {
    fontSize: 18,
    color: colors.textFaint,
    marginLeft: space(2),
  },
  balance: {
    fontSize: 16,
    fontWeight: '500',
    fontVariant: ['tabular-nums'],
    textAlign: 'right',
  },
  spark: { width: SPARK_W, height: SPARK_H, marginRight: space(2) },
  // Lines the sparks up for balances of up to six figures.
  balanceColumn: { minWidth: 88 },
  staleBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: space(1.5),
    paddingVertical: 1,
    borderRadius: 6,
    backgroundColor: colors.warningBg,
  },
  staleDot: {
    width: 5,
    height: 5,
    borderRadius: 3,
    backgroundColor: colors.warning,
  },
  staleText: {
    fontSize: 11,
    fontWeight: '600',
    color: colors.warning,
    letterSpacing: 0.3,
  },
}));
