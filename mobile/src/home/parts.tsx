/** Small pieces shared by the Home sections. */
import { ReactNode } from 'react';
import { Pressable, StyleSheet, Text } from 'react-native';
import Card from '../components/Card';
import { layout, makeStyles, space, useTheme } from '../theme';

/** Rows shown before a list on Home asks to be expanded. */
export const ATTENTION_ROWS = 4;
export const BILL_ROWS = 3;

/** "See all ›" at the right of a SectionHeader. */
export function SectionAction({
  label,
  spoken,
  onPress,
}: {
  label: string;
  /** For VoiceOver, where "See all" needs to say all of what. */
  spoken: string;
  onPress: () => void;
}) {
  const styles = useStyles();
  return (
    <Pressable
      onPress={onPress}
      hitSlop={{ top: 14, bottom: 14, left: 16, right: 16 }}
      accessibilityRole="button"
      accessibilityLabel={spoken}
      style={({ pressed }) => pressed && styles.pressed}>
      <Text style={styles.action}>{label} ›</Text>
    </Pressable>
  );
}

/** A Card that is one button, read out as one sentence. */
export function TapCard({
  summary,
  hint,
  onPress,
  children,
}: {
  summary: string;
  hint: string;
  onPress: () => void;
  children: ReactNode;
}) {
  const styles = useStyles();
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={summary}
      accessibilityHint={hint}
      style={({ pressed }) => pressed && styles.pressed}>
      <Card>{children}</Card>
    </Pressable>
  );
}

/** Last row of a shortened list: "Show all 7" / "Show fewer". */
export function ExpandRow({
  count,
  expanded,
  onToggle,
}: {
  count: number;
  expanded: boolean;
  onToggle: () => void;
}) {
  const styles = useStyles();
  return (
    <Pressable
      onPress={onToggle}
      accessibilityRole="button"
      accessibilityState={{ expanded }}
      style={({ pressed }) => [styles.expand, pressed && styles.pressed]}>
      <Text style={styles.action}>{expanded ? 'Show fewer' : `Show all ${count}`}</Text>
    </Pressable>
  );
}

export function Chevron() {
  const { colors } = useTheme();
  return (
    <Text style={{ fontSize: 18, color: colors.textFaint, marginLeft: space(2) }} maxFontSizeMultiplier={1.3}>
      ›
    </Text>
  );
}

const useStyles = makeStyles(({ colors, type }) => ({
  action: { ...type.small, color: colors.accent, fontWeight: '600' },
  pressed: { opacity: 0.6 },
  expand: {
    minHeight: layout.minTouch,
    alignItems: 'center',
    justifyContent: 'center',
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.border,
  },
}));
