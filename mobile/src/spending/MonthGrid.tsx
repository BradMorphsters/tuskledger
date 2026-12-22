/** Year stepper and twelve month buttons, limited to the mirror's history. */
import { useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { haptic } from '../haptics';
import { layout, makeStyles, radius, space, useTheme } from '../theme';
import { fullMonth, MONTHS_SHORT } from './months';
import StepButton from './StepButton';

interface Props {
  selected: string | null;
  first: string;
  current: string;
  onSelect(month: string): void;
}

export default function MonthGrid({ selected, first, current, onSelect }: Props) {
  const { type } = useTheme();
  const styles = useStyles();
  const [year, setYear] = useState(Number((selected ?? current).slice(0, 4)));
  return (
    <View style={styles.wrap}>
      <View style={styles.years}>
        <StepButton
          back
          label="Previous year"
          disabled={year <= Number(first.slice(0, 4))}
          onPress={() => setYear(year - 1)}
        />
        <Text style={[type.h2, styles.year]}>{year}</Text>
        <StepButton
          label="Next year"
          disabled={year >= Number(current.slice(0, 4))}
          onPress={() => setYear(year + 1)}
        />
      </View>
      <View style={styles.grid}>
        {MONTHS_SHORT.map((name, i) => {
          const month = `${year}-${String(i + 1).padStart(2, '0')}`;
          const disabled = month < first || month > current;
          const on = month === selected;
          return (
            <Pressable
              key={name}
              disabled={disabled}
              onPress={() => {
                haptic.selection();
                onSelect(month);
              }}
              accessibilityRole="button"
              accessibilityLabel={fullMonth(month)}
              accessibilityState={{ selected: on, disabled }}
              style={({ pressed }) => [
                styles.month, on && styles.on, disabled && styles.off, pressed && styles.pressed,
              ]}>
              <Text style={[styles.name, on && styles.nameOn]}>{name}</Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

const useStyles = makeStyles(({ colors }) => ({
  wrap: {
    marginTop: space(3),
    padding: space(2),
    borderRadius: radius.md,
    backgroundColor: colors.surface,
  },
  years: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  year: { fontVariant: ['tabular-nums'] },
  grid: { flexDirection: 'row', flexWrap: 'wrap' },
  month: {
    width: '25%',
    minHeight: layout.minTouch,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radius.sm,
  },
  on: { backgroundColor: colors.accentBg },
  off: { opacity: 0.35 },
  pressed: { opacity: 0.6 },
  name: { fontSize: 15, fontWeight: '500', color: colors.text },
  nameOn: { color: colors.accent, fontWeight: '700' },
}));
