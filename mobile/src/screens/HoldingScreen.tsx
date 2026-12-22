/**
 * Holding — one security across every account that holds it. Pushed with
 * { holdingId }; any of its lots will do.
 *
 * No chart: the mirror has no price history per security.
 */
import { Pressable, StyleSheet, Text, View } from 'react-native';
import Animated, { FadeInDown } from 'react-native-reanimated';
import Card from '../components/Card';
import Chip from '../components/Chip';
import EmptyState from '../components/EmptyState';
import MaskedText from '../components/MaskedText';
import MoneyText from '../components/MoneyText';
import Screen from '../components/Screen';
import SectionHeader from '../components/SectionHeader';
import { portfolio } from '../db/wealthQueries';
import { TaxWatchLink } from '../investing/parts';
import { useAppNavigation, useAppRoute } from '../navigation/types';
import { useMask } from '../privacy';
import {
  formatCurrency,
  formatDelta,
  formatRelative,
  layout,
  makeStyles,
  motion,
  space,
  useTheme,
} from '../theme';
import {
  dateLabel,
  knownBasis,
  type Lot,
  percent,
  type Position,
  serverMs,
  signedPercent,
  staleDays,
  weight,
} from '../wealth/math';
import { HoldingSkeleton } from '../wealth/Skeletons';
import { useMirror } from '../wealth/useMirror';

export default function HoldingScreen() {
  const { holdingId } = useAppRoute<'Holding'>().params;
  const { data, failed } = useMirror(portfolio);
  const position = data?.positions.find((p) => p.lots.some((l) => l.id === holdingId));

  return (
    <Screen title={position?.title ?? 'Holding'}>
      {position && data ? (
        <Detail position={position} total={data.rollup.total_value} />
      ) : !data && !failed ? (
        <HoldingSkeleton />
      ) : (
        <EmptyState
          title={failed ? "Couldn't read this holding" : 'No longer held'}
          message={
            failed
              ? 'Pull down to sync and try again.'
              : 'This position is not in the latest data from your laptop.'
          }
        />
      )}
    </Screen>
  );
}

const quantityText = (n: number) => n.toLocaleString(undefined, { maximumFractionDigits: 4 });

function Detail({ position: p, total }: { position: Position; total: number }) {
  const { type } = useTheme();
  const styles = useStyles();
  const { mask } = useMask();
  const missing = p.lots.filter((l) => knownBasis(l) == null).length;

  return (
    <>
      <Animated.View entering={FadeInDown.duration(motion.slow)} style={styles.hero}>
        <Text style={type.small}>{p.subtitle || p.assetClass}</Text>
        <MoneyText value={p.value} size="hero" style={{ marginTop: space(1) }} />
        {p.gain == null ? null : (
          <Chip
            label={`${formatDelta(p.gain)} (${signedPercent(p.gainPct)}) unrealized`}
            tone={p.gain >= 0 ? 'income' : 'expense'}
            small
            money
            style={{ marginTop: space(2) }}
          />
        )}
      </Animated.View>

      {p.isCash ? null : <TaxWatchLink ticker={p.lots[0].ticker} />}

      <SectionHeader label="Position" />
      <Card padded={false}>
        {/* Cash is its own unit: quantity and price only repeat the value. */}
        {p.isCash ? null : (
          <>
            <Stat label="Quantity" value={mask(quantityText(p.quantity))} first />
            <Stat label="Price" value={formatCurrency(p.price)} />
          </>
        )}
        <Stat label="Share of portfolio" value={percent(weight(p.value, total))} first={p.isCash} />
        <Stat label="Asset class" value={p.assetClass} />
      </Card>

      {p.isCash ? null : (
        <>
          <SectionHeader label="Cost and gain" />
          {p.basis == null || p.gain == null ? (
            <Card>
              <Text style={type.small}>
                {missing < p.lots.length
                  ? `${missing} of ${p.lots.length} accounts don't report a cost basis, so there is no overall gain. Accounts that do show their own below.`
                  : "The institution doesn't report a cost basis, so gain can't be worked out."}
              </Text>
            </Card>
          ) : (
            <Card padded={false}>
              <Stat label="Cost basis" value={formatCurrency(p.basis)} first />
              <Stat
                label="Unrealized gain"
                value={`${p.gain < 0 ? '−' : '+'}${formatCurrency(Math.abs(p.gain))}`}
                tone={p.gain}
              />
              <Stat label="Return on cost" value={signedPercent(p.gainPct)} tone={p.gain} />
            </Card>
          )}
        </>
      )}

      <SectionHeader label={p.lots.length === 1 ? 'Held in' : `Held in ${p.lots.length} accounts`} />
      <Card padded={false}>
        {p.lots.map((l, i) => (
          <LotRow key={l.id} lot={l} isCash={p.isCash} first={i === 0} />
        ))}
      </Card>

      <Freshness lots={p.lots} />
    </>
  );
}

/** `value` goes through MaskedText; a bare quantity must arrive masked. */
function Stat({
  label,
  value,
  first = false,
  tone,
}: {
  label: string;
  value: string;
  first?: boolean;
  /** Colours the value by sign. */
  tone?: number;
}) {
  const { colors, type } = useTheme();
  const styles = useStyles();
  const { say } = useMask();
  const color = tone == null ? colors.text : tone >= 0 ? colors.income : colors.expense;
  return (
    <View
      accessible
      accessibilityLabel={`${label}, ${say(value)}`}
      style={[styles.stat, !first && styles.divider]}>
      <Text style={[type.body, styles.statLabel]}>{label}</Text>
      <MaskedText style={[styles.statValue, { color }]}>{value}</MaskedText>
    </View>
  );
}

function LotRow({ lot, isCash, first }: { lot: Lot; isCash: boolean; first: boolean }) {
  const { colors, type } = useTheme();
  const styles = useStyles();
  const { mask, say } = useMask();
  const navigation = useAppNavigation();
  const basis = isCash ? null : knownBasis(lot);
  const gainPct = basis == null ? null : (lot.value - basis) / basis;
  const quantity = quantityText(lot.quantity);

  return (
    <Pressable
      onPress={() => {
        if (navigation.isFocused()) {
          navigation.push('Transactions', { accountId: lot.account_id, title: lot.account_label });
        }
      }}
      accessibilityRole="button"
      accessibilityHint="Shows this account's transactions"
      accessibilityLabel={[
        lot.account_label,
        say(formatCurrency(lot.value)),
        isCash ? '' : `quantity ${say(quantity)}`,
        gainPct == null
          ? ''
          : `${gainPct >= 0 ? 'up' : 'down'} ${say(percent(Math.abs(gainPct)))}`,
      ].filter(Boolean).join(', ')}
      style={({ pressed }) => [styles.lot, !first && styles.divider, pressed && { opacity: 0.6 }]}>
      <View style={styles.lotLeft}>
        <Text style={type.body} numberOfLines={1}>
          {lot.account_label}
        </Text>
        {isCash ? null : (
          <Text style={[type.small, styles.figures]} numberOfLines={1}>
            {`Quantity ${mask(quantity)}`}
          </Text>
        )}
      </View>
      <View style={styles.lotRight}>
        <MoneyText value={lot.value} />
        {gainPct == null ? null : (
          <MaskedText
            style={[styles.lotGain, { color: gainPct >= 0 ? colors.income : colors.expense }]}>
            {signedPercent(gainPct)}
          </MaskedText>
        )}
      </View>
      <Text style={styles.chevron}>›</Text>
    </Pressable>
  );
}

/** Speaks for the oldest lot, so one fresh account can't hide a stale one. */
function Freshness({ lots }: { lots: Lot[] }) {
  const { colors, type } = useTheme();
  const times = lots.map((l) => serverMs(l.updated_at)).filter((ms) => ms != null);
  const oldest = times.length > 0 ? new Date(Math.min(...times)).toISOString() : null;
  const closeDate = lots[0]?.close_price_date;
  if (!oldest && !closeDate) return null;
  return (
    <Text
      style={[
        type.small,
        { marginTop: space(4) },
        staleDays(oldest) != null && { color: colors.warning },
      ]}>
      {[
        oldest ? `Position updated ${formatRelative(oldest)}.` : '',
        closeDate ? `Price is the market close from ${dateLabel(closeDate)}.` : '',
      ].filter(Boolean).join(' ')}
    </Text>
  );
}

const useStyles = makeStyles(({ colors }) => ({
  hero: { paddingTop: space(2) },
  divider: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border },
  stat: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: layout.minTouch + 4,
    paddingHorizontal: layout.cardPad,
    paddingVertical: space(2.5),
  },
  statLabel: { flex: 1, minWidth: 0, paddingRight: space(3), color: colors.textMuted },
  statValue: {
    fontSize: 16,
    fontWeight: '600',
    textAlign: 'right',
    fontVariant: ['tabular-nums'],
  },
  lot: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: layout.minTouch + 8,
    paddingHorizontal: layout.cardPad,
    paddingVertical: space(3),
  },
  lotLeft: { flex: 1, minWidth: 0, paddingRight: space(3) },
  lotRight: { alignItems: 'flex-end' },
  lotGain: { fontSize: 13, fontWeight: '600', marginTop: 2, fontVariant: ['tabular-nums'] },
  figures: { fontVariant: ['tabular-nums'] },
  chevron: { fontSize: 18, color: colors.textFaint, marginLeft: space(2) },
}));
