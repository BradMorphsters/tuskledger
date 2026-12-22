/**
 * Net worth, how it changed over the chosen range, and the chart. While a
 * finger is on the chart, the numeral and chip describe the point under it.
 *
 * Range and scrub state live here, so using the chart re-renders only the
 * hero. Tapping the numeral opens Wealth.
 */
import { memo, useCallback, useMemo, useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { LineChart, type ScrubPoint } from '../charts';
import Chip from '../components/Chip';
import MoneyText from '../components/MoneyText';
import type { NetWorthPoint } from '../db/queries';
import { useMask } from '../privacy';
import { useSyncStore } from '../sync/manager';
import {
  formatCurrencyWhole,
  formatDelta,
  layout,
  makeStyles,
  maxDisplayFontScale,
  space,
  useTheme,
} from '../theme';
import { lastDays, rangeChange, withLive } from './netWorth';
import { dateLabel, localDate, serverMs } from '../wealth/math';
import { Chevron } from './parts';

// The same day counts as RANGES in wealth/math.ts.
const RANGES = [
  { days: 30, label: '1M', spoken: 'the past month' },
  { days: 91, label: '3M', spoken: 'the past three months' },
  { days: 365, label: '1Y', spoken: 'the past year' },
];

export const HERO_CHART_HEIGHT = 120;

function changeTone(amount: number) {
  const rounded = Math.round(amount);
  return rounded > 0 ? 'income' : rounded < 0 ? 'expense' : 'neutral';
}

interface Props {
  net: number;
  history: NetWorthPoint[];
  now: Date;
  onOpen: () => void;
}

function NetWorthHero({ net, history, now, onOpen }: Props) {
  const { colors, type } = useTheme();
  const styles = useStyles();
  const { hidden, mask, say } = useMask();
  const [range, setRange] = useState(RANGES[1]);
  const [scrub, setScrub] = useState<ScrubPoint | null>(null);

  // The figure is as old as the last sync, as on Wealth.
  const lastSyncedAt = useSyncStore((s) => s.lastSyncedAt);
  const asOf = localDate(new Date(serverMs(lastSyncedAt) ?? now.getTime()));
  const series = useMemo(() => withLive(history, net, asOf), [history, net, asOf]);
  const shown = useMemo(() => lastDays(series, range.days), [series, range]);
  const data = useMemo(() => shown.map((p) => ({ x: p.date, y: p.net_worth })), [shown]);
  const change = useMemo(() => rangeChange(shown, range.days), [shown, range]);
  const formatValue = useCallback((v: number) => mask(formatCurrencyWhole(v)), [mask]);

  let chip: { amount: number; label: string } | null = null;
  if (scrub) {
    const amount = net - scrub.y;
    chip = { amount, label: `${dateLabel(String(scrub.x))} · ${formatDelta(amount)} since` };
  } else if (change) {
    const arrow = { income: '▲ ', expense: '▼ ', neutral: '' }[changeTone(change.amount)];
    const over = change.since ? `since ${dateLabel(change.since)}` : range.label;
    chip = { amount: change.amount, label: `${arrow}${formatDelta(change.amount)} · ${over}` };
  }

  const spokenChange = change
    ? `, ${change.amount < 0 ? 'down' : 'up'} ${say(formatCurrencyWhole(Math.abs(change.amount)))} ${
        change.since ? `since ${dateLabel(change.since)}` : `over ${range.spoken}`
      }`
    : '';

  return (
    <View style={styles.hero}>
      <Pressable
        onPress={onOpen}
        accessibilityRole="button"
        accessibilityLabel={`Net worth ${say(formatCurrencyWhole(net))}${spokenChange}`}
        accessibilityHint="Opens Wealth"
        style={({ pressed }) => pressed && styles.pressed}>
        <View style={styles.caption}>
          <Text style={type.caption} maxFontSizeMultiplier={maxDisplayFontScale}>
            Net worth
          </Text>
          <Chevron />
        </View>
        <MoneyText value={scrub ? scrub.y : net} size="hero" whole />
        {/* Keeps its height when empty, so the chart can't move mid-scrub. */}
        <View style={series.length >= 2 ? styles.chip : undefined}>
          {chip && <Chip label={chip.label} tone={changeTone(chip.amount)} small money />}
        </View>
      </Pressable>
      {/* The buttons stay as long as any range has a line to draw. */}
      {series.length >= 2 && (
        <>
          {data.length >= 2 ? (
            <LineChart
              data={data}
              height={HERO_CHART_HEIGHT}
              trendColor
              scrubbable
              onScrub={setScrub}
              showEndDot
              surfaceColor={colors.bg}
              formatValue={formatValue}
              // The generated summary would speak the change in percent.
              accessibilityLabel={hidden ? 'Net worth chart, amounts hidden' : undefined}
              style={styles.chart}
            />
          ) : (
            <View style={[styles.chart, styles.noChart]}>
              <Text style={type.small}>No history in this range yet</Text>
            </View>
          )}
          <View style={styles.ranges}>
            {RANGES.map((r) => (
              <Chip key={r.label} label={r.label} selected={r === range} onPress={() => setRange(r)} />
            ))}
          </View>
        </>
      )}
    </View>
  );
}

export default memo(NetWorthHero);

const useStyles = makeStyles(() => ({
  hero: { paddingTop: space(2) },
  pressed: { opacity: 0.6 },
  caption: { flexDirection: 'row', alignItems: 'center' },
  chip: { minHeight: space(2) + 24, paddingTop: space(2) },
  // Full bleed: escapes the screen padding.
  chart: { marginTop: space(2), marginHorizontal: -layout.screenPad },
  noChart: { height: HERO_CHART_HEIGHT, alignItems: 'center', justifyContent: 'center' },
  ranges: { flexDirection: 'row', gap: space(2), marginTop: space(2) },
}));
