/**
 * BarChart — vertical bars around a zero line, e.g. monthly net cash flow.
 *
 * Always zero-based: a bar's length is its value, so a trimmed axis would
 * lie. Positive bars go up in green, negative ones down in red; pass
 * `color` to paint every bar the same. There is no Y axis: tap a bar and
 * show its value in the parent (`onSelect`).
 */
import { useEffect, useMemo, useState } from 'react';
import { StyleProp, StyleSheet, Text, View, ViewStyle } from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import Animated, {
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';
import Svg, { Line, Path } from 'react-native-svg';
import { haptic } from '../haptics';
import { makeStyles, motion, useTheme } from '../theme';
import { barPath } from './path';
import {
  bandLayout,
  barSummary,
  compactCurrency,
  extent,
  fitDomain,
  labelIndices,
  linearScale,
} from './scale';
import { useChartWidth } from './useChartWidth';

export interface BarDatum {
  key?: string;
  /** X label; also names the bar in the spoken summary. */
  label: string;
  /** null leaves the slot empty. */
  value: number | null;
  color?: string;
}

export interface BarChartProps {
  data: BarDatum[];
  /** Total height, X labels included. */
  height: number;
  /** One colour for every bar. */
  color?: string;
  positiveColor?: string;
  negativeColor?: string;
  /** Controlled selection; leave undefined to let the chart keep it. */
  selectedIndex?: number | null;
  /** Makes bars tappable. Tapping the selected bar again clears it. */
  onSelect?: (index: number | null) => void;
  /** Dashed reference line: true = mean of the bars, or an exact value. */
  average?: boolean | number;
  averageLabel?: string;
  showLabels?: boolean;
  /** Width to allow per X label before thinning. Default 34. */
  labelWidth?: number;
  /** Colour behind the chart, for the average label's backing. */
  surfaceColor?: string;
  formatValue?: (v: number) => string;
  accessibilityLabel?: string;
  style?: StyleProp<ViewStyle>;
}

const LABEL_H = 20;
const PAD = 4;

export default function BarChart({
  data,
  height,
  color,
  positiveColor,
  negativeColor,
  selectedIndex,
  onSelect,
  average = false,
  averageLabel = 'avg',
  showLabels = true,
  labelWidth = 34,
  surfaceColor,
  formatValue,
  accessibilityLabel,
  style,
}: BarChartProps) {
  const { colors } = useTheme();
  const styles = useStyles();
  const reduced = useReducedMotion();
  const [width, onLayout] = useChartWidth();
  const [ownIndex, setOwnIndex] = useState<number | null>(null);
  const wanted = selectedIndex !== undefined ? selectedIndex : ownIndex;
  const selected = wanted != null && data[wanted]?.value != null ? wanted : null;

  const plotH = Math.max(1, height - (showLabels ? LABEL_H : 0));
  const { slot, bar } = bandLayout(data.length, width);

  const { paths, zeroY, avg, avgY } = useMemo(() => {
    const vs = data.map((d) => d.value).filter((v): v is number => v != null && Number.isFinite(v));
    const mean =
      typeof average === 'number'
        ? average
        : average && vs.length
          ? vs.reduce((a, b) => a + b, 0) / vs.length
          : null;
    const range = extent([...vs, mean]) ?? { min: 0, max: 0 };
    const dom = fitDomain(range.min, range.max, { includeZero: true, pad: 0 });
    const y = linearScale(dom.min, dom.max, plotH - (dom.min < 0 ? PAD : 1), PAD);
    const zero = y(0);
    return {
      zeroY: zero,
      avg: mean,
      avgY: mean == null ? 0 : y(mean),
      paths: data.map((d, i) => {
        if (d.value == null || !Number.isFinite(d.value) || d.value === 0) return '';
        const top = y(d.value);
        // Tiny but non-zero still shows as a 1pt mark.
        const end = Math.abs(top - zero) < 1 ? zero - Math.sign(d.value) : top;
        return barPath(i * slot + (slot - bar) / 2, bar, zero, end);
      }),
    };
  }, [data, average, plotH, slot, bar]);

  // Bars grow out of the zero line once, on mount.
  const measured = width > 0;
  const grow = useSharedValue(reduced ? 1 : 0);
  useEffect(() => {
    if (measured) {
      grow.value = withTiming(1, { duration: motion.slow, easing: motion.easing.out });
    }
  }, [measured, grow]);
  const rise = useAnimatedStyle(() => ({
    // scaleY pivots on the view's middle; the shift moves the pivot to zero.
    transform: [
      { translateY: (zeroY - plotH / 2) * (1 - grow.value) },
      { scaleY: Math.max(0.001, grow.value) },
    ],
  }));

  const tap = useMemo(
    () =>
      Gesture.Tap()
        .enabled(onSelect != null)
        .runOnJS(true)
        .onEnd((e, success) => {
          if (!success || !(slot > 0)) return;
          const i = Math.min(data.length - 1, Math.max(0, Math.floor(e.x / slot)));
          if (data[i]?.value == null) return;
          const next = i === selected ? null : i;
          haptic.selection();
          setOwnIndex(next);
          onSelect?.(next);
        }),
    [onSelect, slot, data, selected],
  );

  const paint = (d: BarDatum) =>
    d.color ??
    color ??
    ((d.value ?? 0) >= 0 ? (positiveColor ?? colors.income) : (negativeColor ?? colors.expense));
  const shown = showLabels ? labelIndices(data.length, slot, labelWidth) : [];
  const textW = Math.max(labelWidth, slot);

  return (
    <GestureDetector gesture={tap}>
      <View
        style={[{ height }, style]}
        onLayout={onLayout}
        collapsable={false}
        accessible
        accessibilityRole="image"
        accessibilityLabel={accessibilityLabel ?? barSummary(data, formatValue)}
      >
        {measured && (
          <View pointerEvents="none" style={StyleSheet.absoluteFill}>
            <Animated.View style={[{ width, height: plotH }, rise]}>
              <Svg width={width} height={plotH}>
                {paths.map((d, i) =>
                  d === '' ? null : (
                    <Path
                      key={data[i].key ?? i}
                      d={d}
                      fill={paint(data[i])}
                      fillOpacity={selected != null && selected !== i ? 0.35 : 1}
                    />
                  ),
                )}
              </Svg>
            </Animated.View>
            <Svg width={width} height={plotH} style={styles.overlay}>
              <Line
                x1={0}
                x2={width}
                y1={zeroY}
                y2={zeroY}
                stroke={colors.border}
                strokeWidth={1}
              />
              {avg != null && (
                <Line
                  x1={0}
                  x2={width}
                  y1={avgY}
                  y2={avgY}
                  stroke={colors.textMuted}
                  strokeWidth={1.5}
                  strokeDasharray={[6, 4]}
                />
              )}
            </Svg>
            {avg != null && (
              <Text
                allowFontScaling={false}
                numberOfLines={1}
                style={[
                  styles.average,
                  {
                    // Above the line, or below it when there is no room.
                    top: avgY >= 18 ? avgY - 17 : avgY + 3,
                    backgroundColor: surfaceColor ?? colors.surface,
                  },
                ]}
              >
                {`${averageLabel} ${(formatValue ?? compactCurrency)(avg)}`}
              </Text>
            )}
            {shown.map((i) => (
              <Text
                key={data[i].key ?? i}
                allowFontScaling={false}
                numberOfLines={1}
                style={[
                  styles.label,
                  {
                    width: textW,
                    // Centred on the bar, nudged in at the chart's edges.
                    left: Math.min(
                      width - textW,
                      Math.max(0, i * slot + slot / 2 - textW / 2),
                    ),
                  },
                  i === selected && styles.labelSelected,
                ]}
              >
                {data[i].label}
              </Text>
            ))}
          </View>
        )}
      </View>
    </GestureDetector>
  );
}

const useStyles = makeStyles(({ colors, type }) => ({
  overlay: { position: 'absolute', left: 0, top: 0 },
  label: {
    ...type.caption,
    position: 'absolute',
    bottom: 0,
    height: 14,
    lineHeight: 14,
    textAlign: 'center',
    fontWeight: '500',
    letterSpacing: 0,
    textTransform: 'none',
  },
  labelSelected: { color: colors.text, fontWeight: '700' },
  average: {
    ...type.caption,
    position: 'absolute',
    right: 0,
    height: 14,
    lineHeight: 14,
    paddingHorizontal: 4,
    borderRadius: 4,
    overflow: 'hidden',
    color: colors.textMuted,
    letterSpacing: 0,
    textTransform: 'none',
    fontVariant: ['tabular-nums'],
  },
}));
