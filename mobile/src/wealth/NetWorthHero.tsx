/**
 * Net worth header: numeral, change, scrubbable chart, and one row of
 * range buttons that each carry their own change. A range the snapshot
 * history can't answer is not offered.
 *
 * Its own component so scrubbing re-renders only this part of the screen.
 */
import { useCallback, useMemo, useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import Animated, { FadeInDown } from 'react-native-reanimated';
import { compactCurrency, LineChart, type ScrubPoint } from '../charts';
import Chip from '../components/Chip';
import MaskedText from '../components/MaskedText';
import MoneyText from '../components/MoneyText';
import type { NetWorthSnapshot } from '../db/queries';
import { haptic } from '../haptics';
import { useMask } from '../privacy';
import { useSyncStore } from '../sync/manager';
import {
  formatCurrencyWhole,
  formatDelta,
  layout,
  makeStyles,
  maxDisplayFontScale,
  motion,
  radius,
  space,
  useTheme,
} from '../theme';
import {
  availableRanges,
  dateLabel,
  hasSplit,
  type HistoryPoint,
  localDate,
  type Metric,
  percent,
  periodChange,
  type RangeKey,
  RANGES,
  serverMs,
  sliceRange,
  withLivePoint,
} from './math';
import Segmented from './Segmented';

const METRICS: readonly { key: Metric; label: string }[] = [
  { key: 'net', label: 'Net worth' },
  { key: 'assets', label: 'Assets' },
  { key: 'liabilities', label: 'Liabilities' },
];

export const HERO_CHART_HEIGHT = 160;

export default function NetWorthHero({
  net,
  history,
}: {
  net: NetWorthSnapshot;
  history: HistoryPoint[];
}) {
  const { colors, type } = useTheme();
  const styles = useStyles();
  const { hidden, mask, say } = useMask();
  const lastSyncedAt = useSyncStore((s) => s.lastSyncedAt);
  const [wantedMetric, setMetric] = useState<Metric>('net');
  const [wantedRange, setRange] = useState<RangeKey>('3M');
  const [scrub, setScrub] = useState<ScrubPoint | null>(null);

  const points = useMemo(() => {
    const synced = serverMs(lastSyncedAt);
    return withLivePoint(
      history,
      { net: net.net, assets: net.assets, liabilities: net.liabilities },
      localDate(synced == null ? new Date() : new Date(synced)),
    );
  }, [history, net, lastSyncedAt]);

  const split = hasSplit(points);
  const metric = split ? wantedMetric : 'net';
  const metricLabel = METRICS.find((m) => m.key === metric)?.label ?? '';
  const ranges = useMemo(() => availableRanges(points), [points]);
  const range = ranges.includes(wantedRange) ? wantedRange : ranges[ranges.length - 1];

  const changes = useMemo(
    () => new Map(ranges.map((r) => [r, periodChange(points, r, metric)])),
    [ranges, points, metric],
  );
  const data = useMemo(
    () =>
      range ? sliceRange(points, range, metric).map((p) => ({ x: p.date, y: p[metric] })) : [],
    [points, range, metric],
  );
  const formatValue = useCallback((v: number) => mask(formatCurrencyWhole(v)), [mask]);

  // Owing more is the bad direction.
  const toneOf = (delta: number) =>
    Math.round(delta) === 0
      ? 'neutral'
      : delta > 0 === (metric !== 'liabilities') ? 'income' : 'expense';
  const toneColor = { neutral: colors.textMuted, income: colors.income, expense: colors.expense };

  const now = net[metric];
  const change = range ? changes.get(range) ?? null : null;
  const spokenRange = RANGES.find((r) => r.key === range)?.spoken ?? '';
  const chip = scrub
    ? {
        delta: now - scrub.y,
        label: `${dateLabel(String(scrub.x))} · ${formatDelta(now - scrub.y)} since`,
      }
    : change
      ? {
          delta: change.delta,
          label: `${formatDelta(change.delta)}${
            change.pct == null ? '' : ` (${percent(Math.abs(change.pct))})`
          } · ${spokenRange}`,
        }
      : null;
  const lineColor = change ? toneColor[toneOf(change.delta)] : colors.accent;

  return (
    <Animated.View entering={FadeInDown.duration(motion.slow)} style={styles.hero}>
      {split && (
        <Segmented options={METRICS} value={metric} onChange={setMetric} style={styles.toggle} />
      )}
      <Text style={type.caption}>{metricLabel}</Text>
      <MoneyText
        value={scrub ? scrub.y : now}
        size="hero"
        whole
        style={{ marginTop: space(1) }}
      />
      {/* Keeps its height, so the chart can't move mid-scrub. */}
      {data.length >= 2 && (
        <View style={styles.chipSlot}>
          {chip && <Chip label={chip.label} tone={toneOf(chip.delta)} small money />}
        </View>
      )}

      {data.length >= 2 ? (
        <LineChart
          data={data}
          height={HERO_CHART_HEIGHT}
          color={lineColor}
          scrubbable
          onScrub={setScrub}
          showEndDot
          surfaceColor={colors.bg}
          formatValue={formatValue}
          accessibilityLabel={
            hidden
              ? `${metricLabel} chart, amounts hidden`
              : `${metricLabel} chart, ${spokenRange}, from ${formatValue(data[0].y ?? 0)} to ${formatValue(now)}`
          }
          style={styles.chart}
        />
      ) : (
        <Text style={[type.small, { marginTop: space(2) }]}>
          {ranges.length === 0
            ? 'The chart starts once your laptop has saved a few daily snapshots.'
            : `Not enough history to chart ${metricLabel.toLowerCase()} over this period.`}
        </Text>
      )}

      {/* Outside the chart's condition, so a gap never strands the user. */}
      <View style={ranges.length > 0 ? styles.ranges : undefined}>
        {ranges.map((r) => {
          const on = r === range;
          const c = changes.get(r) ?? null;
          const spoken = RANGES.find((x) => x.key === r)?.spoken ?? r;
          return (
            <Pressable
              key={r}
              onPress={() => {
                if (on) return;
                haptic.selection();
                setRange(r);
              }}
              accessibilityRole="button"
              accessibilityState={{ selected: on }}
              accessibilityLabel={`${spoken}, ${
                c == null
                  ? 'not enough history'
                  : `${c.delta >= 0 ? 'up' : 'down'} ${say(formatCurrencyWhole(Math.abs(c.delta)))}`
              }`}
              style={({ pressed }) => [
                styles.range,
                on && styles.rangeOn,
                pressed && !on && { opacity: 0.6 },
              ]}>
              <Text
                style={[styles.rangeLabel, on && { color: colors.text }]}
                maxFontSizeMultiplier={maxDisplayFontScale}>
                {r}
              </Text>
              <MaskedText
                style={[
                  styles.rangeDelta,
                  { color: c ? toneColor[toneOf(c.delta)] : colors.textFaint },
                ]}
                numberOfLines={1}
                adjustsFontSizeToFit
                minimumFontScale={0.8}
                maxFontSizeMultiplier={maxDisplayFontScale}>
                {c == null ? '—' : `${c.delta > 0 ? '+' : ''}${compactCurrency(c.delta)}`}
              </MaskedText>
            </Pressable>
          );
        })}
      </View>
    </Animated.View>
  );
}

const useStyles = makeStyles(({ colors }) => ({
  hero: { paddingTop: space(2) },
  toggle: { marginBottom: space(5) },
  chipSlot: { minHeight: 26, marginTop: space(2) },
  chart: { marginTop: space(3), marginHorizontal: -layout.screenPad },
  ranges: { flexDirection: 'row', gap: space(1.5), marginTop: space(3) },
  range: {
    flex: 1,
    // A lone range must not stretch into a full-width bar.
    maxWidth: 120,
    minHeight: layout.minTouch + 4,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: space(1),
    paddingVertical: space(1.5),
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: 'transparent',
  },
  rangeOn: { backgroundColor: colors.surface, borderColor: colors.border },
  rangeLabel: { fontSize: 13, fontWeight: '700', color: colors.textMuted },
  rangeDelta: { fontSize: 12, fontWeight: '500', marginTop: 2, fontVariant: ['tabular-nums'] },
}));
