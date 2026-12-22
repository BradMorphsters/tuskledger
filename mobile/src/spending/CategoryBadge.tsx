/** The category's glyph in a circle. Decorative: the name is always near. */
import { StyleSheet, Text, View } from 'react-native';
import { categoryGlyph } from '../components/categoryGlyph';
import { space, useTheme } from '../theme';

export default function CategoryBadge({ category, size }: { category: string | null; size: number }) {
  const { colors } = useTheme();
  const glyph = categoryGlyph(category, colors);
  return (
    <View
      accessibilityElementsHidden
      style={[styles.circle, { width: size, height: size, borderRadius: size / 2, backgroundColor: glyph.bg }]}>
      <Text style={{ fontSize: size * 0.45, fontWeight: '700', color: glyph.fg }} allowFontScaling={false}>
        {glyph.emoji ?? glyph.initial}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  circle: { alignItems: 'center', justifyContent: 'center', marginRight: space(3) },
});
