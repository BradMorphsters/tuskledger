/**
 * Spark — tiny trend line for list rows. No axis, fill, touch or motion.
 *
 * Pass `width` in a list: it skips the measuring pass, so rows draw on
 * their first frame. When the row already speaks the number, set
 * `decorative` to keep the line out of VoiceOver.
 */
import { memo, useMemo } from 'react';
import { StyleProp, View, ViewStyle } from 'react-native';
import Svg, { Path } from 'react-native-svg';
import { useTheme } from '../theme';
import { downsample, monotonePath, toRuns } from './path';
import { extent, fitDomain, linearScale, lineSummary } from './scale';
import { useChartWidth } from './useChartWidth';

export interface SparkProps {
  data: readonly (number | null)[];
  width?: number;
  height?: number;
  /** Default: green when it ends at or above its start, red otherwise. */
  color?: string;
  strokeWidth?: number;
  decorative?: boolean;
  accessibilityLabel?: string;
  style?: StyleProp<ViewStyle>;
}

function Spark({
  data,
  width,
  height = 28,
  color,
  strokeWidth = 1.5,
  decorative = false,
  accessibilityLabel,
  style,
}: SparkProps) {
  const { colors } = useTheme();
  const [measured, onLayout] = useChartWidth();
  const w = width ?? measured;

  const d = useMemo(() => {
    const range = extent(data);
    if (!range || w <= 0) return '';
    const dom = fitDomain(range.min, range.max, { pad: 0 });
    // Half a stroke of room so round caps aren't cut at the edges.
    const m = strokeWidth;
    const x = linearScale(0, data.length - 1, m, w - m);
    const y = linearScale(dom.min, dom.max, height - m, m);
    return toRuns(data.map((v, i) => ({ x: x(i), y: v == null ? null : y(v) })))
      .map((run) => monotonePath(downsample(run, 48)))
      .join('');
  }, [data, w, height, strokeWidth]);

  const vs = data.filter((v): v is number => v != null && Number.isFinite(v));
  const rising = vs.length === 0 || vs[vs.length - 1] >= vs[0];

  return (
    <View
      pointerEvents="none"
      style={[{ width, height }, style]}
      onLayout={width == null ? onLayout : undefined}
      accessible={!decorative}
      accessibilityElementsHidden={decorative}
      accessibilityRole="image"
      accessibilityLabel={decorative ? undefined : (accessibilityLabel ?? lineSummary(vs))}
    >
      {d !== '' && (
        <Svg width={w} height={height}>
          <Path
            d={d}
            fill="none"
            stroke={color ?? (rising ? colors.income : colors.expense)}
            strokeWidth={strokeWidth}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </Svg>
      )}
    </View>
  );
}

export default memo(Spark);
