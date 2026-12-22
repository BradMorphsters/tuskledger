/** Segmented control: equal-width options, one always selected. */
import { Pressable, Text, View, type ViewStyle } from 'react-native';
import { haptic } from '../haptics';
import { layout, makeStyles, maxDisplayFontScale, radius } from '../theme';

interface Props<K extends string> {
  options: readonly { key: K; label: string }[];
  value: K;
  // NoInfer: a setState function would widen K to string.
  onChange(key: NoInfer<K>): void;
  style?: ViewStyle;
}

export default function Segmented<K extends string>({ options, value, onChange, style }: Props<K>) {
  const styles = useStyles();
  return (
    <View style={[styles.track, style]}>
      {options.map((o) => {
        const on = o.key === value;
        return (
          <Pressable
            key={o.key}
            onPress={() => {
              if (on) return;
              haptic.selection();
              onChange(o.key);
            }}
            accessibilityRole="button"
            accessibilityState={{ selected: on }}
            accessibilityLabel={o.label}
            hitSlop={{ top: 4, bottom: 4 }}
            style={({ pressed }) => [
              styles.option,
              on && styles.optionOn,
              pressed && !on && { opacity: 0.6 },
            ]}>
            <Text
              style={[styles.label, on && styles.labelOn]}
              numberOfLines={1}
              adjustsFontSizeToFit
              minimumFontScale={0.8}
              maxFontSizeMultiplier={maxDisplayFontScale}>
              {o.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

const useStyles = makeStyles(({ colors }) => ({
  track: {
    flexDirection: 'row',
    backgroundColor: colors.surfaceElevated,
    borderRadius: radius.md,
    padding: 2,
  },
  option: {
    flex: 1,
    minHeight: layout.minTouch - 8,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 6,
    borderRadius: radius.md - 2,
    borderWidth: 1,
    borderColor: 'transparent',
  },
  optionOn: { backgroundColor: colors.surface, borderColor: colors.border },
  label: { fontSize: 13, fontWeight: '600', color: colors.textMuted },
  labelOn: { color: colors.text },
}));
