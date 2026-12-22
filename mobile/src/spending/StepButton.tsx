/** ‹ or › in a 44pt target, for stepping through months and years. */
import { Pressable, StyleSheet, Text } from 'react-native';
import { layout, useTheme } from '../theme';

interface Props {
  back?: boolean;
  label: string;
  disabled: boolean;
  onPress(): void;
}

export default function StepButton({ back = false, label, disabled, onPress }: Props) {
  const { colors } = useTheme();
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled }}
      style={({ pressed }) => [styles.button, { opacity: disabled ? 0.25 : pressed ? 0.5 : 1 }]}>
      <Text style={[styles.arrow, { color: colors.accent }]} allowFontScaling={false}>{back ? '‹' : '›'}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  button: { width: layout.minTouch, height: layout.minTouch, alignItems: 'center', justifyContent: 'center' },
  arrow: { fontSize: 30, lineHeight: 32 },
});
