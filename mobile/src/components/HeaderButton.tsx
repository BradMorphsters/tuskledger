/**
 * Icon button for the Screen header: 44pt target around a small glyph.
 * SettingsButton is the gear, ready for a Screen's `actions` slot.
 */
import { Pressable, StyleSheet } from 'react-native';
import { useAppNavigation } from '../navigation/types';
import { layout, useTheme } from '../theme';
import TabIcon, { type TabIconName } from './TabIcon';

interface Props {
  icon: TabIconName;
  /** Spoken by VoiceOver. */
  label: string;
  onPress(): void;
  /** Defaults to the accent colour. */
  color?: string;
}

export default function HeaderButton({ icon, label, onPress, color }: Props) {
  const { colors } = useTheme();
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={label}
      style={({ pressed }) => [styles.button, pressed && { opacity: 0.5 }]}>
      <TabIcon name={icon} color={color ?? colors.accent} size={22} />
    </Pressable>
  );
}

export function SettingsButton() {
  const navigation = useAppNavigation();
  const { colors } = useTheme();
  return (
    <HeaderButton
      icon="settings"
      label="Settings"
      color={colors.textMuted}
      onPress={() => {
        // A second tap during the transition would push Settings twice.
        if (navigation.isFocused()) navigation.push('Settings');
      }}
    />
  );
}

const styles = StyleSheet.create({
  button: {
    width: layout.minTouch,
    height: layout.minTouch,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
