/** Plain accent-coloured text button with a full-size touch target. */
import { Pressable, StyleSheet, Text } from 'react-native';
import { layout, radius, space, useTheme } from '../theme';

interface Props {
  label: string;
  onPress(): void;
  disabled?: boolean;
  /** When the visible label is too short to stand alone. */
  spoken?: string;
}

export default function TextButton({ label, onPress, disabled = false, spoken }: Props) {
  const { colors } = useTheme();
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled}
      hitSlop={{ top: 14, bottom: 14, left: 10, right: 10 }}
      accessibilityRole="button"
      accessibilityLabel={spoken ?? label}
      accessibilityState={{ disabled }}
      style={({ pressed }) => ({ opacity: disabled ? 0.35 : pressed ? 0.5 : 1 })}>
      <Text style={[styles.text, { color: colors.accent }]}>{label}</Text>
    </Pressable>
  );
}

/** Filled button for the bottom of a sheet or an empty state. */
export function PrimaryButton({ label, onPress }: { label: string; onPress(): void }) {
  const { colors } = useTheme();
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      style={({ pressed }) => [styles.primary, { backgroundColor: colors.accent, opacity: pressed ? 0.8 : 1 }]}>
      <Text style={[styles.primaryText, { color: colors.onAccent }]}>{label}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  text: { fontSize: 14, fontWeight: '600' },
  primary: {
    minHeight: layout.minTouch + 4,
    borderRadius: radius.md,
    paddingHorizontal: space(5),
    paddingVertical: space(2.5),
    alignItems: 'center',
    justifyContent: 'center',
  },
  primaryText: { fontSize: 16, fontWeight: '700', textAlign: 'center' },
});
