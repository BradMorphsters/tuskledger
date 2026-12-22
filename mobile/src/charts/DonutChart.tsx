/**
 * DonutChart — part-to-whole ring with rounded segments and a centre slot.
 *
 * Tap a segment to select it: it grows a little and the others dim. Tap it
 * again, or the hole, to clear. Works uncontrolled, or pass `selectedKey`
 * to drive it from a legend.
 *
 * Identity must not rest on colour alone: pair it with a legend or list
 * that names each segment (`donutRamp` returns the same default colours).
 */
import { ReactNode, useEffect, useMemo, useState } from 'react';
import { StyleProp, StyleSheet, View, ViewStyle } from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import Animated, {
  useAnimatedProps,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';
import Svg, { Path } from 'react-native-svg';
import { haptic } from '../haptics';
import { motion, useTheme } from '../theme';
import { donutRamp } from './color';
import { donutArcPath, donutHit, donutLayout } from './path';
import { donutSummary } from './scale';

export interface DonutSegment {
  key: string;
  label: string;
  /** Zero, negative and invalid values are not drawn. */
  value: number;
  color?: string;
}

export interface DonutChartProps {
  segments: DonutSegment[];
  /** Outer diameter in points. Default 180. */
  size?: number;
  /** Ring thickness. Default 18. */
  thickness?: number;
  /** Space between segments along the ring, in points. Default 3. */
  gap?: number;
  /** Controlled selection; leave undefined to let the chart keep it. */
  selectedKey?: string | null;
  onSelect?: (segment: DonutSegment | null) => void;
  /** Ring colour when there is nothing to show. */
  trackColor?: string;
  formatValue?: (v: number) => string;
  accessibilityLabel?: string;
  style?: StyleProp<ViewStyle>;
  /** Centre content. */
  children?: ReactNode;
}

/** How far a selected segment grows outward; the ring leaves room for it. */
const GROW = 4;
const DIM = 0.6;

const AnimatedPath = Animated.createAnimatedComponent(Path);

export default function DonutChart({
  segments,
  size = 180,
  thickness = 18,
  gap = 3,
  selectedKey,
  onSelect,
  trackColor,
  formatValue,
  accessibilityLabel,
  style,
  children,
}: DonutChartProps) {
  const { colors, scheme } = useTheme();
  const reduced = useReducedMotion();
  const [ownKey, setOwnKey] = useState<string | null>(null);
  const wanted = selectedKey !== undefined ? selectedKey : ownKey;

  const c = size / 2;
  const r1 = Math.max(1, c - GROW);
  const r0 = Math.max(0, r1 - thickness);
  const mid = (r0 + r1) / 2;

  const arcs = useMemo(
    () =>
      donutLayout(
        segments.map((s) => s.value),
        { gap: gap / mid, minSweep: 3 / mid },
      ),
    [segments, gap, mid],
  );
  const ramp = donutRamp(colors, segments.length, scheme === 'light');
  // A key that is no longer drawn must not leave the whole ring dimmed.
  const selected = arcs.some((a) => segments[a.index].key === wanted) ? wanted : null;

  const tap = useMemo(
    () =>
      Gesture.Tap()
        .runOnJS(true)
        .onEnd((e, success) => {
          if (!success) return;
          const hit = donutHit(e.x - c, e.y - c, r0, r1, arcs);
          const seg = hit < 0 ? null : segments[arcs[hit].index];
          const next = seg && seg.key !== selected ? seg : null;
          if (!next && selected == null) return;
          haptic.selection();
          setOwnKey(next?.key ?? null);
          onSelect?.(next);
        }),
    [arcs, segments, c, r0, r1, selected, onSelect],
  );

  const enter = useSharedValue(reduced ? 1 : 0);
  useEffect(() => {
    enter.value = withTiming(1, { duration: motion.slow, easing: motion.easing.out });
  }, [enter]);
  const entrance = useAnimatedStyle(() => ({
    opacity: enter.value,
    transform: [{ scale: 0.94 + 0.06 * enter.value }],
  }));

  return (
    <View style={[{ width: size, height: size }, style]}>
      <GestureDetector gesture={tap}>
        {/* Only the ring is the "image"; centre content stays readable. */}
        <Animated.View
          style={[{ width: size, height: size }, entrance]}
          collapsable={false}
          accessible
          accessibilityRole="image"
          accessibilityLabel={accessibilityLabel ?? donutSummary(segments, formatValue)}
        >
          <Svg width={size} height={size} pointerEvents="none">
            {arcs.length === 0 && (
              <Path
                d={donutArcPath(c, c, r0, r1, 0, Math.PI * 2)}
                fill={trackColor ?? colors.border}
              />
            )}
            {arcs.map((a) => {
              const seg = segments[a.index];
              return (
                <Segment
                  key={seg.key}
                  c={c}
                  r0={r0}
                  r1={r1}
                  start={a.start}
                  end={a.end}
                  color={seg.color ?? ramp[a.index]}
                  selected={seg.key === selected}
                  dimmed={selected != null && seg.key !== selected}
                />
              );
            })}
          </Svg>
        </Animated.View>
      </GestureDetector>
      {children != null && (
        <View pointerEvents="box-none" style={[styles.centre, { padding: GROW + thickness + 6 }]}>
          {children}
        </View>
      )}
    </View>
  );
}

function Segment({
  c,
  r0,
  r1,
  start,
  end,
  color,
  selected,
  dimmed,
}: {
  c: number;
  r0: number;
  r1: number;
  start: number;
  end: number;
  color: string;
  selected: boolean;
  dimmed: boolean;
}) {
  const grow = useSharedValue(selected ? 1 : 0);
  const dim = useSharedValue(dimmed ? 1 : 0);
  useEffect(() => {
    grow.value = withTiming(selected ? 1 : 0, { duration: motion.base, easing: motion.easing.out });
    dim.value = withTiming(dimmed ? 1 : 0, { duration: motion.base });
  }, [selected, dimmed, grow, dim]);

  const animatedProps = useAnimatedProps(() => ({
    d: donutArcPath(c, c, r0, r1 + GROW * grow.value, start, end),
    fillOpacity: 1 - DIM * dim.value,
  }));
  return <AnimatedPath animatedProps={animatedProps} fill={color} />;
}

const styles = StyleSheet.create({
  centre: { ...StyleSheet.absoluteFillObject, alignItems: 'center', justifyContent: 'center' },
});
