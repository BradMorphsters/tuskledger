/**
 * PaceChart — the Spending pace card's two running totals by day of month.
 *
 *   - This month through today: solid line with a soft fill, coloured by
 *     the caller (green under pace, red over), ending in a dot at today.
 *   - The N-month average curve across the full month, dashed.
 *
 * Zero-based, because these are cumulative totals. Glanceable only: no
 * axes and no scrubbing. The figures are in the card's text, so VoiceOver
 * gets a plain description here instead of the numbers a second time.
 */
import { useMemo } from 'react';
import { ViewStyle } from 'react-native';
import { LineChart } from '../charts';
import { PacePoint } from '../db/pace';

interface Props {
  points: PacePoint[];
  /** MTD line colour: the theme's income under pace, expense over. */
  color: string;
  height?: number;
  style?: ViewStyle;
}

export default function PaceChart({ points, color, height = 96, style }: Props) {
  const { mtd, baseline } = useMemo(
    () => ({
      mtd: points.map((p) => ({ x: p.day, y: p.mtd })),
      baseline: points.map((p) => ({ x: p.day, y: p.baseline })),
    }),
    [points],
  );
  if (points.length === 0) return null;
  return (
    <LineChart
      data={mtd}
      baseline={baseline}
      height={height}
      color={color}
      includeZero
      showEndDot
      accessibilityLabel="Line chart of this month's spending by day against your usual pace"
      style={style}
    />
  );
}
