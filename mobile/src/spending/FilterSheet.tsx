/**
 * All the Transactions filters in one bottom sheet. Choices are a draft
 * until the button at the bottom applies them; it counts the matches as
 * they change. Closing the sheet any other way leaves the list as it was.
 */
import { type ReactNode, useEffect, useState } from 'react';
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import Chip from '../components/Chip';
import { transactionsSummary, type FilterOptions } from '../db/spendingQueries';
import { haptic } from '../haptics';
import { layout, makeStyles, radius, space, useTheme } from '../theme';
import BottomSheet from './BottomSheet';
import {
  activeFilterCount,
  DATE_PRESETS,
  NO_FILTERS,
  parseAmount,
  toggled,
  TYPES,
  type TxnFilters,
} from './filters';
import MonthGrid from './MonthGrid';
import { fullMonth, monthOf } from './months';
import TextButton, { PrimaryButton } from './TextButton';

interface Props {
  visible: boolean;
  filters: TxnFilters;
  options: FilterOptions;
  today: string;
  onApply(f: TxnFilters): void;
  onClose(): void;
}

const COUNT_DELAY_MS = 120;
const CATEGORIES_SHOWN = 8;

const amountText = (n: number | null) => (n == null ? '' : String(n));

export default function FilterSheet({ visible, filters, options, today, onApply, onClose }: Props) {
  const styles = useStyles();
  const [draft, setDraft] = useState(filters);
  // The typed text, kept apart from its value so "12." can be finished.
  const [min, setMin] = useState('');
  const [max, setMax] = useState('');
  const [picking, setPicking] = useState(false);
  const [allCategories, setAllCategories] = useState(false);
  const [count, setCount] = useState<number | null>(null);

  // Each opening starts from what the list is showing.
  useEffect(() => {
    if (!visible) return;
    setDraft(filters);
    setMin(amountText(filters.min));
    setMax(amountText(filters.max));
    setPicking(filters.date.kind === 'month');
    setAllCategories(false);
  }, [visible]);

  useEffect(() => {
    if (!visible) return;
    let stale = false;
    const timer = setTimeout(() => {
      transactionsSummary(draft, today).then(
        (s) => !stale && setCount(s.count),
        () => !stale && setCount(null),
      );
    }, COUNT_DELAY_MS);
    return () => {
      stale = true;
      clearTimeout(timer);
    };
  }, [visible, draft, today]);

  const change = (part: Partial<TxnFilters>) => setDraft((d) => ({ ...d, ...part }));
  const reset = () => {
    // The search field is outside this sheet, so it stays.
    setDraft({ ...NO_FILTERS, search: draft.search });
    setMin('');
    setMax('');
    setPicking(false);
  };

  // Ticked categories stay in view even when the list is cut short.
  const categories = allCategories
    ? options.categories
    : options.categories.filter((c, i) => i < CATEGORIES_SHOWN || draft.categories.includes(c));
  const month = draft.date.kind === 'month' ? draft.date.month : null;
  const current = monthOf(today);

  return (
    <BottomSheet
      visible={visible}
      onClose={onClose}
      title="Filters"
      headerLeft={
        <TextButton label="Reset" spoken="Reset filters" disabled={activeFilterCount(draft) === 0} onPress={reset} />
      }
      footer={
        <PrimaryButton
          label={
            count == null ? 'Show transactions'
              : count === 0 ? 'No matches'
                : `Show ${count.toLocaleString()} transaction${count === 1 ? '' : 's'}`
          }
          onPress={() => {
            onApply(draft);
            onClose();
          }}
        />
      }>
      <Section title="Date">
        <View style={styles.chips}>
          {DATE_PRESETS.map((p) => (
            <Chip
              key={p.kind}
              label={p.label}
              selected={!picking && draft.date.kind === p.kind}
              onPress={() => {
                setPicking(false);
                change({ date: { kind: p.kind } });
              }}
            />
          ))}
          <Chip
            label={month ? fullMonth(month) : 'Pick a month'}
            selected={picking}
            onPress={() => {
              setPicking(true);
              if (!month) change({ date: { kind: 'month', month: current } });
            }}
          />
        </View>
        {picking ? (
          <MonthGrid
            selected={month}
            first={options.firstMonth ?? current}
            current={current}
            onSelect={(m) => change({ date: { kind: 'month', month: m } })}
          />
        ) : null}
      </Section>

      <Section title="Type">
        <View style={styles.chips}>
          {TYPES.map((t) => (
            <Chip
              key={t.type}
              label={t.label}
              selected={draft.type === t.type}
              onPress={() => change({ type: t.type })}
            />
          ))}
        </View>
      </Section>

      <Section title="Amount">
        <View style={styles.amounts}>
          <AmountField
            label="Minimum"
            text={min}
            onChange={(t) => {
              setMin(t);
              change({ min: parseAmount(t) });
            }}
          />
          <AmountField
            label="Maximum"
            text={max}
            onChange={(t) => {
              setMax(t);
              change({ max: parseAmount(t) });
            }}
          />
        </View>
      </Section>

      {options.accounts.length > 1 ? (
        <Section title="Accounts">
          <View style={styles.list}>
            {options.accounts.map((a) => (
              <CheckRow
                key={a.id}
                label={a.closed ? `${a.label} (closed)` : a.label}
                checked={draft.accountIds.includes(a.id)}
                onPress={() => change({ accountIds: toggled(draft.accountIds, a.id) })}
              />
            ))}
          </View>
        </Section>
      ) : null}

      {options.categories.length > 0 ? (
        <Section title="Categories">
          <View style={styles.list}>
            {categories.map((c) => (
              <CheckRow
                key={c}
                label={c}
                checked={draft.categories.includes(c)}
                onPress={() => change({ categories: toggled(draft.categories, c) })}
              />
            ))}
          </View>
          {categories.length < options.categories.length ? (
            <View style={styles.more}>
              <TextButton
                label={`Show all ${options.categories.length} categories`}
                onPress={() => setAllCategories(true)}
              />
            </View>
          ) : null}
        </Section>
      ) : null}
    </BottomSheet>
  );
}

function AmountField({ label, text, onChange }: { label: string; text: string; onChange(t: string): void }) {
  const { colors, scheme } = useTheme();
  const styles = useStyles();
  return (
    <View style={styles.amount}>
      <Text style={styles.dollar}>$</Text>
      <TextInput
        style={styles.input}
        value={text}
        onChangeText={onChange}
        placeholder={label}
        placeholderTextColor={colors.textFaint}
        keyboardType="decimal-pad"
        keyboardAppearance={scheme}
        maxLength={12}
        accessibilityLabel={`${label} amount in dollars`}
      />
    </View>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  const { type } = useTheme();
  return (
    <View style={{ marginTop: space(5) }}>
      <Text style={[type.caption, { marginBottom: space(2.5) }]} accessibilityRole="header">{title}</Text>
      {children}
    </View>
  );
}

function CheckRow({ label, checked, onPress }: { label: string; checked: boolean; onPress(): void }) {
  const { type } = useTheme();
  const styles = useStyles();
  return (
    <Pressable
      onPress={() => {
        haptic.selection();
        onPress();
      }}
      accessibilityRole="checkbox"
      accessibilityLabel={label}
      accessibilityState={{ checked }}
      style={({ pressed }) => [styles.check, pressed && { opacity: 0.6 }]}>
      <Text style={[type.body, styles.checkLabel]} numberOfLines={2}>{label}</Text>
      <View style={[styles.box, checked && styles.boxOn]}>
        {checked ? <Text style={styles.tick} allowFontScaling={false}>✓</Text> : null}
      </View>
    </Pressable>
  );
}

const useStyles = makeStyles(({ colors }) => ({
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: space(2) },
  amounts: { flexDirection: 'row', gap: space(3) },
  amount: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: layout.minTouch,
    paddingHorizontal: space(3),
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surface,
  },
  dollar: { fontSize: 16, color: colors.textMuted, marginRight: space(1) },
  input: {
    flex: 1,
    fontSize: 16,
    color: colors.text,
    paddingVertical: space(2.5),
    fontVariant: ['tabular-nums'],
  },
  list: { borderRadius: radius.md, backgroundColor: colors.surface, overflow: 'hidden' },
  check: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: layout.minTouch,
    paddingHorizontal: space(3),
    paddingVertical: space(2),
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.borderSubtle,
  },
  checkLabel: { flex: 1, marginRight: space(3) },
  box: {
    width: 22,
    height: 22,
    borderRadius: 11,
    borderWidth: 1.5,
    borderColor: colors.textFaint,
    alignItems: 'center',
    justifyContent: 'center',
  },
  boxOn: { backgroundColor: colors.accent, borderColor: colors.accent },
  tick: { fontSize: 13, fontWeight: '800', color: colors.onAccent },
  more: { alignItems: 'flex-start', marginTop: space(4) },
}));
