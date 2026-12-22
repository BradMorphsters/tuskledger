/**
 * What stays above the Transactions list: the search field with the
 * Filters button, a removable chip per active filter, and the count and
 * net of everything that matches.
 */
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import MaskedText from '../components/MaskedText';
import { haptic } from '../haptics';
import { useMask } from '../privacy';
import { formatCurrency, layout, makeStyles, maxDisplayFontScale, radius, space, useTheme } from '../theme';
import {
  activeFilterCount,
  filterChips,
  summaryNet,
  type FilterChip,
  type FilterSummary,
  type TxnFilters,
} from './filters';
import TextButton from './TextButton';

interface Props {
  filters: TxnFilters;
  /** The live text; `filters.search` trails it by the debounce. */
  searchText: string;
  onSearchText(text: string): void;
  accountLabel(id: number): string;
  onChange(f: TxnFilters): void;
  onClear(): void;
  onOpenFilters(): void;
  summary: FilterSummary | null;
}

export default function FilterBar({
  filters, searchText, onSearchText, accountLabel, onChange, onClear, onOpenFilters, summary,
}: Props) {
  const { colors, scheme } = useTheme();
  const styles = useStyles();
  const count = activeFilterCount(filters);
  const chips = filterChips(filters, accountLabel);
  return (
    <View style={styles.bar}>
      <View style={styles.row}>
        <View style={styles.searchWrap}>
          <Text style={styles.searchIcon} accessible={false} allowFontScaling={false}>⌕</Text>
          <TextInput
            style={styles.search}
            placeholder="Search merchant or memo"
            placeholderTextColor={colors.textFaint}
            value={searchText}
            onChangeText={onSearchText}
            autoCapitalize="none"
            autoCorrect={false}
            returnKeyType="search"
            clearButtonMode="while-editing"
            keyboardAppearance={scheme}
            maxFontSizeMultiplier={maxDisplayFontScale}
            accessibilityLabel="Search transactions"
          />
        </View>
        <Pressable
          onPress={onOpenFilters}
          accessibilityRole="button"
          accessibilityLabel={count ? `Filters, ${count} active` : 'Filters'}
          style={({ pressed }) => [styles.button, count > 0 && styles.buttonOn, pressed && { opacity: 0.6 }]}>
          <Text
            style={[styles.buttonText, count > 0 && styles.buttonTextOn]}
            maxFontSizeMultiplier={maxDisplayFontScale}>
            Filters
          </Text>
          {count > 0 ? (
            <View style={styles.badge}>
              <Text style={styles.badgeText} allowFontScaling={false}>{count}</Text>
            </View>
          ) : null}
        </Pressable>
      </View>
      {chips.length > 0 ? (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
          style={styles.chips}
          contentContainerStyle={styles.chipsContent}>
          {chips.map((c) => (
            <Pill
              key={c.key}
              chip={c}
              onRemove={() => {
                haptic.selection();
                onChange(c.without);
              }}
            />
          ))}
          <View style={styles.clear}>
            <TextButton label="Clear all" spoken="Clear all filters" onPress={onClear} />
          </View>
        </ScrollView>
      ) : null}
      <SummaryLine summary={summary} />
    </View>
  );
}

function Pill({ chip, onRemove }: { chip: FilterChip; onRemove(): void }) {
  const { mask, say } = useMask();
  const styles = useStyles();
  return (
    <Pressable
      onPress={onRemove}
      hitSlop={{ top: 7, bottom: 7, left: 3, right: 3 }}
      accessibilityRole="button"
      accessibilityLabel={`Remove filter ${chip.money ? say(chip.label) : chip.label}`}
      style={({ pressed }) => [styles.pill, pressed && { opacity: 0.6 }]}>
      <Text style={[styles.pillText, styles.pillLabel]} numberOfLines={1}>
        {chip.money ? mask(chip.label) : chip.label}
      </Text>
      <Text style={styles.pillText}>✕</Text>
    </Pressable>
  );
}

function SummaryLine({ summary }: { summary: FilterSummary | null }) {
  const { type } = useTheme();
  const styles = useStyles();
  // Holds the line's height until the first count is in.
  if (!summary) return <View style={styles.summary}><Text style={type.small}> </Text></View>;
  const { net, excluded } = summaryNet(summary);
  const noun = summary.count === 1 ? 'transaction' : 'transactions';
  return (
    <View style={styles.summary}>
      <Text style={[type.small, styles.count]}>
        {summary.count.toLocaleString()} {noun}
        {excluded > 0 ? ` · net leaves out ${excluded.toLocaleString()} transfer${excluded === 1 ? '' : 's'}` : ''}
      </Text>
      {summary.count > 0 ? (
        <MaskedText style={styles.net}>
          {net < 0 ? '−' : '+'}{formatCurrency(Math.abs(net))} net
        </MaskedText>
      ) : null}
    </View>
  );
}

const useStyles = makeStyles(({ colors }) => ({
  bar: {
    paddingTop: space(2),
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.border,
  },
  row: { flexDirection: 'row', gap: space(2), paddingHorizontal: layout.screenPad },
  searchWrap: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: layout.minTouch,
    paddingHorizontal: space(3),
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.borderSubtle,
    backgroundColor: colors.surface,
  },
  searchIcon: { fontSize: 17, color: colors.textFaint, marginRight: space(2) },
  search: { flex: 1, color: colors.text, paddingVertical: space(2.5), fontSize: 15 },
  button: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space(1.5),
    minHeight: layout.minTouch,
    paddingHorizontal: space(3.5),
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surface,
  },
  buttonOn: { borderColor: colors.accent, backgroundColor: colors.accentBg },
  buttonText: { fontSize: 14, fontWeight: '600', color: colors.textMuted },
  buttonTextOn: { color: colors.accent },
  badge: {
    minWidth: 18,
    height: 18,
    paddingHorizontal: 5,
    borderRadius: 9,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.accent,
  },
  badgeText: { fontSize: 11, fontWeight: '800', color: colors.onAccent },
  // Without these a horizontal ScrollView in a column stretches or squashes.
  chips: { flexGrow: 0, flexShrink: 0 },
  chipsContent: {
    alignItems: 'center',
    gap: space(2),
    paddingHorizontal: layout.screenPad,
    paddingTop: space(3),
    paddingBottom: space(1),
  },
  clear: { paddingHorizontal: space(1) },
  pill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space(1.5),
    paddingHorizontal: space(3),
    paddingVertical: space(1.5),
    borderRadius: 999,
    backgroundColor: colors.accentBg,
  },
  pillText: { fontSize: 13, fontWeight: '600', color: colors.accent },
  pillLabel: { maxWidth: 220 },
  summary: {
    flexDirection: 'row',
    alignItems: 'baseline',
    justifyContent: 'space-between',
    gap: space(3),
    paddingHorizontal: layout.screenPad,
    paddingVertical: space(2),
  },
  count: { flexShrink: 1 },
  net: { fontSize: 13, fontWeight: '600', color: colors.text, fontVariant: ['tabular-nums'], textAlign: 'right' },
}));
