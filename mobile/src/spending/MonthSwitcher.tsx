/**
 * ‹ December 2026 ›, between the mirror's first month and this one. A
 * sideways swipe on the bar steps too.
 */
import { AccessibilityInfo, StyleSheet, Text, View } from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import { haptic } from '../haptics';
import { layout, maxDisplayFontScale, space, useTheme } from '../theme';
import { addMonths, fullMonth } from './months';
import StepButton from './StepButton';

interface Props {
  month: string;
  first: string;
  current: string;
  onChange(month: string): void;
}

const SWIPE = 40;

export default function MonthSwitcher({ month, first, current, onChange }: Props) {
  const { type } = useTheme();
  const step = (n: number) => {
    const next = addMonths(month, n);
    if (next < first || next > current) return;
    haptic.selection();
    AccessibilityInfo.announceForAccessibility(fullMonth(next));
    onChange(next);
  };
  const swipe = Gesture.Pan()
    .runOnJS(true)
    .activeOffsetX([-15, 15])
    .failOffsetY([-12, 12])
    .onEnd((e) => {
      if (Math.abs(e.translationX) >= SWIPE) step(e.translationX < 0 ? 1 : -1);
    });
  return (
    <GestureDetector gesture={swipe}>
      <View style={styles.row} collapsable={false}>
        <StepButton back label="Previous month" disabled={month <= first} onPress={() => step(-1)} />
        <Text
          style={[type.h2, styles.label]}
          numberOfLines={1}
          adjustsFontSizeToFit
          maxFontSizeMultiplier={maxDisplayFontScale}>
          {fullMonth(month)}
        </Text>
        <StepButton label="Next month" disabled={month >= current} onPress={() => step(1)} />
      </View>
    </GestureDetector>
  );
}

const styles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    minHeight: layout.minTouch,
    marginHorizontal: -space(3), // line the arrows up with the cards
  },
  label: { flex: 1, textAlign: 'center' },
});
