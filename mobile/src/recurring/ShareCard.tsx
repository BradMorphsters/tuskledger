/** What the recurring cost is made of: a ring and the names beside it. */
import { useMemo, useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { DonutChart, donutRamp } from '../charts';
import Card from '../components/Card';
import MaskedText from '../components/MaskedText';
import { haptic } from '../haptics';
import { useMask } from '../privacy';
import { formatCurrencyWhole, makeStyles, maxDisplayFontScale, space, useTheme } from '../theme';
import { OTHER, percent, type Share } from './view';

export default function ShareCard({ shares }: { shares: Share[] }) {
  const { colors, scheme, type } = useTheme();
  const styles = useStyles();
  const { hidden, mask, say } = useMask();
  const [picked, setPicked] = useState<string | null>(null);
  const segments = useMemo(() => {
    const ramp = donutRamp(colors, shares.length, scheme === 'light');
    return shares.map((s, i) => ({ ...s, color: s.key === OTHER ? colors.textFaint : ramp[i] }));
  }, [shares, colors, scheme]);
  const slice = segments.find((s) => s.key === picked);

  return (
    <Card>
      <View style={styles.wrap}>
        <DonutChart
          segments={segments}
          size={128}
          thickness={16}
          selectedKey={slice?.key ?? null}
          onSelect={(s) => setPicked(s?.key ?? null)}
          formatValue={(v) => mask(formatCurrencyWhole(v))}
          accessibilityLabel={hidden ? 'Share of recurring cost, amounts hidden' : undefined}>
          {slice ? (
            <MaskedText style={styles.centre} numberOfLines={1} maxFontSizeMultiplier={maxDisplayFontScale}>
              {percent(slice.share)}
            </MaskedText>
          ) : null}
        </DonutChart>
        <View style={styles.legend}>
          {segments.map((s) => (
            <Pressable
              key={s.key}
              onPress={() => {
                haptic.selection();
                setPicked(s.key === picked ? null : s.key);
              }}
              hitSlop={{ left: 8, right: 8 }}
              accessibilityRole="button"
              accessibilityState={{ selected: s.key === picked }}
              accessibilityLabel={say(`${s.label}, ${percent(s.share)}`)}
              style={styles.item}>
              <View style={[styles.dot, { backgroundColor: s.color }]} />
              <Text style={[type.small, styles.name, s.key === picked && styles.on]} numberOfLines={1}>{s.label}</Text>
              <Text style={[type.small, styles.share]}>{mask(percent(s.share))}</Text>
            </Pressable>
          ))}
        </View>
      </View>
    </Card>
  );
}

const useStyles = makeStyles(({ colors }) => ({
  wrap: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: space(4) },
  centre: { fontSize: 17, fontWeight: '700', color: colors.text, textAlign: 'center' },
  legend: { flex: 1, minWidth: 150 },
  item: { flexDirection: 'row', alignItems: 'center', minHeight: 32, paddingVertical: space(1) },
  dot: { width: 8, height: 8, borderRadius: 4, marginRight: space(2) },
  name: { flex: 1, minWidth: 0, marginRight: space(2) },
  on: { color: colors.text, fontWeight: '600' },
  share: { fontVariant: ['tabular-nums'], textAlign: 'right' },
}));
