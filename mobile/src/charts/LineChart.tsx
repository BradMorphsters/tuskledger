/**
 * LineChart — smoothed line with gradient fill and finger scrubbing.
 *
 *   - Draws edge to edge. The only width it reserves is half an end dot
 *     and, with yAxis="right", the tick labels.
 *   - The Y domain hugs the data (net worth must not be zero-anchored).
 *     Pass `includeZero` for cumulative series like the spending pace.
 *   - `baseline` is a second series on the same axes, drawn dashed.
 *   - Null values leave a hole in the line.
 *
 * Scrubbing: the hairline and dot are plain Views moved by shared values on
 * the UI thread; only a change of point crosses to JS, for `onScrub` and
 * the haptic tick. The dot snaps to real points, so it always marks exactly
 * the value being read out. The svg itself never re-renders while
 * scrubbing, even if the parent does.
 *
 * Two pans race for the finger: a sideways drag starts at once, a short
 * hold starts in place. A drag that begins vertically fails both and is
 * left to the parent ScrollView.
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { StyleProp, StyleSheet, Text, View, ViewStyle } from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import Animated, {
  SharedValue,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';
import Svg, { Defs, Line, LinearGradient, Path, Stop } from 'react-native-svg';
import { scheduleOnRN } from 'react-native-worklets';
import { haptic } from '../haptics';
import { makeStyles, motion, useTheme } from '../theme';
import { areaPath, downsample, monotonePath, nearestIndex, Pt, toRuns } from './path';
import {
  compactCurrency,
  extent,
  fitDomain,
  linearScale,
  lineSummary,
  niceDomain,
  xValues,
} from './scale';
import { useChartWidth } from './useChartWidth';

export interface LinePoint {
  /** Number, ISO date (spaced by real time) or any label (spaced evenly). */
  x: number | string;
  y: number | null;
  label?: string;
}

export interface ScrubPoint extends LinePoint {
  y: number;
  /** Position in the `data` prop. */
  index: number;
  /** Baseline value at the same x, when there is one. */
  baselineY: number | null;
}

export interface LineChartProps {
  data: LinePoint[];
  height: number;
  /** Line colour. Wins over `trendColor`; defaults to the accent. */
  color?: string;
  /** Green when the series ends at or above its start, red otherwise. */
  trendColor?: boolean;
  /** Reference series, dashed. May cover more x than `data`. */
  baseline?: LinePoint[];
  baselineColor?: string;
  /** Gradient area under the line. Default true. */
  fill?: boolean;
  scrubbable?: boolean;
  /** Nearest point while scrubbing, null on release. Fires on change only. */
  onScrub?: (point: ScrubPoint | null) => void;
  showEndDot?: boolean;
  yAxis?: 'none' | 'right';
  includeZero?: boolean;
  /** Horizontal inset on both sides; 0 = full bleed. */
  inset?: number;
  /** Colour behind the chart, for the ring around the dots. */
  surfaceColor?: string;
  /** Axis ticks and the spoken summary. Defaults to compact currency. */
  formatValue?: (v: number) => string;
  accessibilityLabel?: string;
  style?: StyleProp<ViewStyle>;
}

const PAD_TOP = 8;
const PAD_BOTTOM = 8;
const DOT = 10;
const RING = 2;
const DOT_BOX = DOT + RING * 2;
const TICK_H = 14;
/** A const, not StyleSheet.x inline: worklets copy whatever they capture. */
const HAIR = StyleSheet.hairlineWidth;
const DRAW_MS = motion.slow + motion.base;
const FAST = motion.fast;
/** Sparse series glide between points instead of jumping. */
const GLIDE_FROM = 12;
const GLIDE_MS = 90;

interface Geometry {
  /** Changes only when what is drawn changes. */
  sig: string;
  line: string;
  area: string;
  base: string;
  /** Scrub targets in pixels, valid points only, and their data index. */
  px: number[];
  py: number[];
  src: number[];
  ticks: { y: number; label: string }[];
  plotRight: number;
  width: number;
  height: number;
}

function buildGeometry(
  p: Pick<
    LineChartProps,
    'data' | 'baseline' | 'height' | 'yAxis' | 'includeZero' | 'showEndDot' | 'formatValue'
  > & { width: number; inset: number },
): Geometry | null {
  const { data, baseline = [], width, height, inset } = p;
  if (width <= 0 || height <= 0) return null;
  const range = extent([...data, ...baseline].map((d) => d.y));
  if (!range) return null;

  const opts = { includeZero: p.includeZero };
  const nice = p.yAxis === 'right' ? niceDomain(range.min, range.max, opts) : null;
  const dom = nice ?? fitDomain(range.min, range.max, opts);
  const labels = (nice?.ticks ?? []).map((t) =>
    p.formatValue ? p.formatValue(t) : compactCurrency(t, { step: nice?.step }),
  );
  // ~6.4pt per 11pt digit, plus a gap before the label column.
  const gutter = labels.length ? Math.max(...labels.map((l) => l.length)) * 6.4 + 10 : 0;
  const edge = p.showEndDot ? DOT_BOX / 2 : 0;
  const left = inset;
  const plotRight = Math.max(left + 1, width - inset - gutter);

  const [xs, bxs] = xValues([data.map((d) => d.x), baseline.map((d) => d.x)]);
  const xr = extent([...xs, ...bxs]) ?? { min: 0, max: 0 };
  const sx = linearScale(xr.min, xr.max, left, Math.max(left + 1, plotRight - edge));
  const sy = linearScale(dom.min, dom.max, height - PAD_BOTTOM, PAD_TOP);

  const place = (d: LinePoint, x: number) => ({
    x: sx(x),
    y: d.y != null && Number.isFinite(d.y) ? sy(d.y) : null,
  });
  // More than one vertex per point of width is invisible; drop the rest.
  const thin = (pts: { x: number; y: number | null }[]) => {
    const total = Math.max(1, pts.length);
    const budget = Math.max(60, Math.round(width));
    return toRuns(pts).flatMap((run, i): { x: number; y: number | null }[] => {
      const kept: Pt[] = downsample(run, Math.max(4, (budget * run.length) / total));
      return i ? [{ x: kept[0].x, y: null }, ...kept] : kept;
    });
  };

  const main = data.map((d, i) => place(d, xs[i]));
  const drawn = thin(main);
  const line = monotonePath(drawn);
  const area = areaPath(drawn, height);
  const base = monotonePath(thin(baseline.map((d, i) => place(d, bxs[i]))));

  const px: number[] = [];
  const py: number[] = [];
  const src: number[] = [];
  main.forEach((m, i) => {
    if (m.y == null) return;
    px.push(m.x);
    py.push(m.y);
    src.push(i);
  });
  const ticks = labels.map((label, i) => ({ y: sy(nice!.ticks[i]), label }));
  const sig = [line, base, labels.join(), data.length, width, height, plotRight].join('|');
  return { sig, line, area, base, px, py, src, ticks, plotRight, width, height };
}

export default function LineChart(props: LineChartProps) {
  const {
    data,
    height,
    color,
    trendColor,
    baseline,
    showEndDot,
    yAxis = 'none',
    includeZero,
    inset = 0,
    formatValue,
    accessibilityLabel,
    style,
  } = props;
  const { colors } = useTheme();
  const [width, onLayout] = useChartWidth();

  const geom = useMemo(
    () =>
      buildGeometry({
        data,
        baseline,
        width,
        height,
        inset,
        yAxis,
        includeZero,
        showEndDot,
        formatValue,
      }),
    [data, baseline, width, height, inset, yAxis, includeZero, showEndDot, formatValue],
  );

  const values = data.map((d) => d.y).filter((y): y is number => y != null && Number.isFinite(y));
  const rising = values.length === 0 || values[values.length - 1] >= values[0];
  const stroke = color ?? (trendColor ? (rising ? colors.income : colors.expense) : colors.accent);

  return (
    <View
      style={[{ height }, style]}
      onLayout={onLayout}
      accessible
      accessibilityRole="image"
      accessibilityLabel={accessibilityLabel ?? lineSummary(values, formatValue)}
    >
      {geom && <Plot {...props} geom={geom} stroke={stroke} />}
    </View>
  );
}

// ── Plot: the drawn layers plus the scrub overlay ────────────────────

interface LayerState {
  id: number;
  geom: Geometry;
  stroke: string;
}

function Plot({
  geom: incoming,
  stroke,
  data,
  baseline,
  baselineColor,
  fill = true,
  scrubbable = false,
  onScrub,
  showEndDot = false,
  surfaceColor,
}: LineChartProps & { geom: Geometry; stroke: string }) {
  const { colors } = useTheme();
  const styles = useStyles();
  const reduced = useReducedMotion();

  // New data cross-fades: the old layer stays mounted while it fades out.
  // Compared by signature, because parents often pass a fresh but identical
  // array, not least on every onScrub-driven render.
  const [current, setCurrent] = useState<LayerState>({ id: 0, geom: incoming, stroke });
  const [leaving, setLeaving] = useState<LayerState | null>(null);
  if (current.geom.sig !== incoming.sig) {
    setLeaving(current);
    setCurrent({ id: current.id + 1, geom: incoming, stroke });
  } else if (current.stroke !== stroke) {
    setCurrent({ ...current, stroke });
  }
  useEffect(() => {
    if (!leaving) return;
    const t = setTimeout(() => setLeaving(null), motion.base + 50);
    return () => clearTimeout(t);
  }, [leaving]);

  const geom = current.geom;
  const active = useSharedValue(0); // 0 resting, 1 scrubbing
  const idx = useSharedValue(-1);
  const cx = useSharedValue(0);
  const cy = useSharedValue(0);

  // Latest props for the JS side, so the gesture needn't be rebuilt.
  const live = useRef({ data, baseline, onScrub, src: geom.src });
  const scrubbing = useRef(false);
  useEffect(() => {
    live.current = { data, baseline, onScrub, src: geom.src };
  });

  const emit = useCallback((i: number) => {
    const { data: points, baseline: ref, onScrub: report, src } = live.current;
    if (i < 0) {
      if (scrubbing.current) report?.(null);
      scrubbing.current = false;
      return;
    }
    const p = points[src[i]];
    if (!p || p.y == null) return;
    scrubbing.current = true;
    haptic.selection();
    report?.({
      ...p,
      y: p.y,
      index: src[i],
      baselineY: ref?.find((b) => b.x === p.x)?.y ?? null,
    });
  }, []);

  // Data swapped (or unmounted) mid-scrub: the old index means nothing now.
  useEffect(
    () => () => {
      idx.value = -1;
      active.value = 0;
      emit(-1);
    },
    [geom.sig, emit, idx, active],
  );

  const gesture = useMemo(() => {
    const { px, py } = geom;
    const glide = !reduced && px.length > 1 && geom.plotRight / px.length > GLIDE_FROM;

    const track = (x: number) => {
      'worklet';
      const i = nearestIndex(px, x);
      if (i < 0 || i === idx.value) return;
      const first = idx.value < 0;
      idx.value = i;
      if (glide && !first) {
        cx.value = withTiming(px[i], { duration: GLIDE_MS });
        cy.value = withTiming(py[i], { duration: GLIDE_MS });
      } else {
        cx.value = px[i];
        cy.value = py[i];
      }
      if (first) active.value = withTiming(1, { duration: FAST });
      scheduleOnRN(emit, i);
    };
    // onEnd, not onFinalize: the pan that loses the race is finalized too,
    // and must not clear the winner's state.
    const release = () => {
      'worklet';
      idx.value = -1;
      active.value = withTiming(0, { duration: FAST });
      scheduleOnRN(emit, -1);
    };
    const pan = () =>
      Gesture.Pan()
        .enabled(scrubbable)
        .maxPointers(1)
        .onStart((e) => {
          'worklet';
          track(e.x);
        })
        .onUpdate((e) => {
          'worklet';
          track(e.x);
        })
        .onEnd(() => {
          'worklet';
          release();
        });
    // Separate recognisers on purpose: a pan with activateAfterLongPress
    // fails once the finger moves 10pt, so it can't also handle drags.
    return Gesture.Race(
      pan().activeOffsetX([-10, 10]).failOffsetY([-8, 8]),
      pan().activateAfterLongPress(180),
    );
  }, [geom, scrubbable, reduced, emit, active, idx, cx, cy]);

  const hairline = useAnimatedStyle(() => ({
    opacity: active.value,
    transform: [{ translateX: cx.value - HAIR }],
  }));
  const scrubDot = useAnimatedStyle(() => ({
    opacity: active.value,
    transform: [
      { translateX: cx.value - DOT_BOX / 2 },
      { translateY: cy.value - DOT_BOX / 2 },
    ],
  }));

  const ring = surfaceColor ?? colors.surface;
  const shared = {
    fill,
    showEndDot,
    ring,
    active,
    baselineColor: baselineColor ?? colors.textMuted,
  };
  const layers = leaving ? [leaving, current] : [current];

  return (
    <GestureDetector gesture={gesture}>
      <View style={StyleSheet.absoluteFill} collapsable={false}>
        {layers.map((l) => (
          <Layer
            key={l.id}
            {...shared}
            geom={l.geom}
            stroke={l.stroke}
            first={l.id === 0}
            leaving={l !== current}
          />
        ))}
        {scrubbable && (
          <>
            <Animated.View pointerEvents="none" style={[styles.hairline, hairline]} />
            <Animated.View
              pointerEvents="none"
              style={[styles.dot, { backgroundColor: stroke, borderColor: ring }, scrubDot]}
            />
          </>
        )}
      </View>
    </GestureDetector>
  );
}

// ── Layer: one drawn dataset ─────────────────────────────────────────

const Layer = memo(function Layer({
  geom,
  stroke,
  baselineColor,
  fill,
  showEndDot,
  ring,
  active,
  first,
  leaving,
}: {
  geom: Geometry;
  stroke: string;
  baselineColor: string;
  fill: boolean;
  showEndDot: boolean;
  ring: string;
  active: SharedValue<number>;
  /** The mount layer wipes in left to right; later ones cross-fade. */
  first: boolean;
  leaving: boolean;
}) {
  const { colors } = useTheme();
  const styles = useStyles();
  const reduced = useReducedMotion();
  const wipe = useSharedValue(first && !reduced ? 0 : 1);
  const opacity = useSharedValue(first || reduced ? 1 : 0);
  const { width, height } = geom;

  useEffect(() => {
    wipe.value = withTiming(1, { duration: DRAW_MS, easing: motion.easing.inOut });
  }, [wipe]);
  useEffect(() => {
    opacity.value = withTiming(leaving ? 0 : 1, { duration: motion.base });
  }, [leaving, opacity]);

  const fade = useAnimatedStyle(() => ({ opacity: opacity.value }));
  // A wipe made of two opposite translations: the clip box slides in while
  // its content stays put. Transforms only, so no layout work per frame.
  const clip = useAnimatedStyle(() => ({
    transform: [{ translateX: (wipe.value - 1) * width }],
  }));
  const counter = useAnimatedStyle(() => ({
    transform: [{ translateX: (1 - wipe.value) * width }],
  }));
  const endDot = useAnimatedStyle(() => ({
    opacity: Math.max(0, (wipe.value - 0.9) * 10) * (1 - active.value),
  }));

  const n = geom.px.length;
  return (
    <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, fade]}>
      {geom.ticks.length > 0 && (
        <>
          <Svg width={width} height={height} style={StyleSheet.absoluteFill}>
            {geom.ticks.map((t) => (
              <Line
                key={t.y}
                x1={0}
                x2={geom.plotRight}
                y1={t.y}
                y2={t.y}
                stroke={colors.border}
                strokeWidth={HAIR}
              />
            ))}
          </Svg>
          {geom.ticks.map((t) => (
            <Text
              key={t.y}
              allowFontScaling={false}
              numberOfLines={1}
              style={[
                styles.tick,
                { top: Math.min(height - TICK_H, Math.max(0, t.y - TICK_H / 2)) },
              ]}
            >
              {t.label}
            </Text>
          ))}
        </>
      )}

      <Animated.View style={[styles.clip, { width, height }, clip]}>
        <Animated.View style={[{ width, height }, counter]}>
          <Svg width={width} height={height}>
            <Defs>
              <LinearGradient
                id="area"
                gradientUnits="userSpaceOnUse"
                x1={0}
                y1={0}
                x2={0}
                y2={height}
              >
                <Stop offset={0} stopColor={stroke} stopOpacity={0.26} />
                <Stop offset={1} stopColor={stroke} stopOpacity={0} />
              </LinearGradient>
            </Defs>
            {fill && geom.area !== '' && <Path d={geom.area} fill="url(#area)" />}
            {geom.base !== '' && (
              <Path
                d={geom.base}
                fill="none"
                stroke={baselineColor}
                strokeWidth={1.5}
                strokeDasharray={[5, 4]}
              />
            )}
            {geom.line !== '' && (
              <Path
                d={geom.line}
                fill="none"
                stroke={stroke}
                strokeWidth={2}
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            )}
          </Svg>
        </Animated.View>
      </Animated.View>

      {showEndDot && n > 0 && (
        <Animated.View
          style={[
            styles.dot,
            {
              left: geom.px[n - 1] - DOT_BOX / 2,
              top: geom.py[n - 1] - DOT_BOX / 2,
              backgroundColor: stroke,
              borderColor: ring,
            },
            endDot,
          ]}
        />
      )}
    </Animated.View>
  );
});

const useStyles = makeStyles(({ colors, type }) => ({
  clip: { position: 'absolute', left: 0, top: 0, overflow: 'hidden' },
  hairline: {
    position: 'absolute',
    left: 0,
    top: 0,
    bottom: 0,
    width: HAIR * 2,
    backgroundColor: colors.textFaint,
  },
  dot: {
    position: 'absolute',
    left: 0,
    top: 0,
    width: DOT_BOX,
    height: DOT_BOX,
    borderRadius: DOT_BOX / 2,
    borderWidth: RING,
  },
  tick: {
    ...type.caption,
    position: 'absolute',
    right: 0,
    height: TICK_H,
    lineHeight: TICK_H,
    fontWeight: '500',
    letterSpacing: 0,
    textTransform: 'none',
    fontVariant: ['tabular-nums'],
  },
}));
