/**
 * ProgressBar — thin rounded bar for category spend, income vs
 * spending comparisons, allocation fills. Pure View, no animation —
 * it renders inside lists and should stay cheap.
 */
import { View, ViewStyle } from 'react-native';
import { makeStyles, useTheme } from '../theme';

interface Props {
  /** 0..1, clamped. */
  progress: number;
  /** Defaults to the theme accent. */
  color?: string;
  height?: number;
  style?: ViewStyle;
}

export default function ProgressBar({
  progress,
  color,
  height = 4,
  style,
}: Props) {
  const { colors } = useTheme();
  const styles = useStyles();
  const pct = Math.max(0, Math.min(1, progress));
  return (
    <View style={[styles.track, { height, borderRadius: height / 2 }, style]}>
      <View
        style={{
          width: `${pct * 100}%`,
          height,
          borderRadius: height / 2,
          backgroundColor: color ?? colors.accent,
        }}
      />
    </View>
  );
}

const useStyles = makeStyles(({ colors }) => ({
  track: {
    backgroundColor: colors.surfaceElevated,
    overflow: 'hidden',
    width: '100%',
  },
}));
