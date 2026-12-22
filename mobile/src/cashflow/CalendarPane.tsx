/** A month of days: what happened, what is expected, and the day tapped. */
import { type ReactNode, useMemo, useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import Card from '../components/Card';
import MoneyText from '../components/MoneyText';
import SectionHeader from '../components/SectionHeader';
import SkeletonBlock from '../components/SkeletonBlock';
import type { CashFlowDoc } from '../docs/types';
import { haptic } from '../haptics';
import { useMask } from '../privacy';
import { Row, Stats } from '../recurring/rows';
import { addMonths, dayOf, fullMonth, longMonth, monthOf } from '../spending/months';
import StepButton from '../spending/StepButton';
import { useLocalQuery } from '../spending/useLocalQuery';
import { useOpen } from '../spending/useOpen';
import { useSyncStore } from '../sync/manager';
import {
  formatCurrency, formatCurrencyWhole, layout, makeStyles, maxDisplayFontScale, radius, space, useTheme,
} from '../theme';
import {
  type Day, daySpoken, dayTitle, defaultDay, expectedEvents, isIncome, type MonthView, monthView, WEEKDAYS,
} from './calendar';
import { deviceFirstWeekday } from './deviceWeek';
import { actualRows } from './queries';

export default function CalendarPane({ data, today }: { data: CashFlowDoc; today: string }) {
  const { type } = useTheme();
  const styles = useStyles();
  const dataVersion = useSyncStore((s) => s.dataVersion);
  const first = deviceFirstWeekday();
  const current = monthOf(today);
  const [ahead, setAhead] = useState(false);
  const [picked, setPicked] = useState<string | null>(null);
  const month = ahead ? addMonths(current, 1) : current;

  const actual = useLocalQuery(() => actualRows(`${current}-01`, today), [current, today, dataVersion]);
  const expected = useMemo(() => expectedEvents(data, today), [data, today]);
  const v = useMemo(
    () => monthView(month, today, first, actual.data ?? [], expected),
    [month, today, first, actual.data, expected],
  );
  const selected = v.days.find((d) => d.date === picked) ?? v.days.find((d) => d.date === defaultDay(v, today));

  if (actual.data === undefined && !actual.failed) return <GridSkeleton />;

  const step = (next: boolean) => {
    haptic.selection();
    setAhead(next);
    setPicked(null);
  };
  return (
    <View>
      <View style={styles.head}>
        <StepButton back label={longMonth(current)} disabled={!ahead} onPress={() => step(false)} />
        <Text style={[type.h2, styles.month]} accessibilityRole="header">{fullMonth(month)}</Text>
        <StepButton label={longMonth(addMonths(current, 1))} disabled={ahead} onPress={() => step(true)} />
      </View>
      <Totals v={v} />
      <Card style={styles.card}>
        <Grid v={v} first={first} selected={selected?.date ?? null} onSelect={setPicked} />
        <Legend past={!ahead} />
      </Card>
      {actual.failed && !ahead ? (
        <Text style={[type.small, styles.note]}>{"Couldn't read this month's transactions, so only expected items show."}</Text>
      ) : null}
      {selected ? <DayList day={selected} /> : null}
      <Text style={[type.small, styles.note]}>
        Expected days hold known bills and paychecks only, not everyday spending. Transfers are left out.
      </Text>
    </View>
  );
}

function Totals({ v }: { v: MonthView }) {
  const inflow = v.actualIn + v.expectedIn;
  const out = v.actualOut + v.expectedOut;
  const still = (n: number) => (n >= 0.5 ? `${formatCurrencyWhole(n)} expected` : null);
  return (
    <Stats
      items={[
        { label: 'In', value: inflow, tone: inflow > 0 ? 'income' : 'neutral', detail: still(v.expectedIn) },
        { label: 'Out', value: out, detail: still(v.expectedOut) },
        { label: 'Net', value: inflow - out, tone: 'auto', signed: true },
      ]}
    />
  );
}

function Grid({ v, first, selected, onSelect }: {
  v: MonthView;
  first: number;
  selected: string | null;
  onSelect(date: string): void;
}) {
  const styles = useStyles();
  return (
    <View>
      <View style={styles.week} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
        {WEEKDAYS.map((_, i) => (
          <Text key={i} style={styles.weekday} allowFontScaling={false}>{WEEKDAYS[(i + first) % 7].charAt(0)}</Text>
        ))}
      </View>
      {v.weeks.map((week, w) => (
        <View key={w} style={styles.week}>
          {week.map((day, i) =>
            day ? (
              <DayCell key={day.date} day={day} on={day.date === selected} onSelect={onSelect} />
            ) : (
              <View key={i} style={styles.cell} />
            ),
          )}
        </View>
      ))}
    </View>
  );
}

function DayCell({ day, on, onSelect }: { day: Day; on: boolean; onSelect(date: string): void }) {
  const styles = useStyles();
  const { say } = useMask();
  const today = day.when === 'today';
  return (
    <Pressable
      onPress={() => {
        if (on) return;
        haptic.selection();
        onSelect(day.date);
      }}
      accessibilityRole="button"
      accessibilityState={{ selected: on }}
      accessibilityLabel={say(daySpoken(day, formatCurrencyWhole))}
      style={({ pressed }) => [
        styles.cell, styles.day, today && styles.today, on && styles.on, pressed && !on && { opacity: 0.6 },
      ]}>
      <Text
        style={[styles.number, day.when === 'past' && styles.past, (today || on) && styles.strong]}
        maxFontSizeMultiplier={maxDisplayFontScale}>
        {dayOf(day.date)}
      </Text>
      <View style={styles.marks}>
        {day.actualIn > 0 ? <Mark kind="in" /> : null}
        {day.expectedIn > 0 ? <Mark kind="in" expected /> : null}
        {day.actualOut > 0 ? <Mark kind="out" /> : null}
        {day.expectedOut > 0 ? <Mark kind="out" expected /> : null}
      </View>
    </Pressable>
  );
}

/** In and out differ by shape as well as colour; expected ones are hollow. */
function Mark({ kind, expected = false }: { kind: 'in' | 'out'; expected?: boolean }) {
  const { colors } = useTheme();
  const styles = useStyles();
  const color = kind === 'in' ? colors.income : colors.expense;
  return (
    <View
      style={[
        kind === 'in' ? styles.dot : styles.dash,
        expected ? { borderWidth: 1, borderColor: color } : { backgroundColor: color },
      ]}
    />
  );
}

function Legend({ past }: { past: boolean }) {
  const { type } = useTheme();
  const styles = useStyles();
  const item = (label: string, mark: ReactNode) => (
    <View key={label} style={styles.legendItem}>
      {mark}
      <Text style={type.small}>{label}</Text>
    </View>
  );
  return (
    <View style={styles.legend} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
      {past ? item('In', <Mark kind="in" />) : null}
      {past ? item('Out', <Mark kind="out" />) : null}
      {item('Expected in', <Mark kind="in" expected />)}
      {item('Expected out', <Mark kind="out" expected />)}
    </View>
  );
}

function DayList({ day }: { day: Day }) {
  const { type } = useTheme();
  const styles = useStyles();
  const open = useOpen();
  if (day.actual.length + day.expected.length === 0) {
    return (
      <>
        <SectionHeader label={dayTitle(day.date)} />
        <Card>
          <Text style={type.small}>
            {day.when === 'past' ? 'No money in or out.' : day.when === 'today' ? 'Nothing yet today.' : 'Nothing expected.'}
          </Text>
        </Card>
      </>
    );
  }
  const net = day.actualIn + day.expectedIn - day.actualOut - day.expectedOut;
  return (
    <>
      <SectionHeader
        label={dayTitle(day.date)}
        right={<MoneyText value={net} size="small" tone="muted" signed />}
      />
      <Card padded={false}>
        {day.actual.length > 0 ? <Text style={[type.caption, styles.group]}>Actual</Text> : null}
        {day.actual.map((r, i) => {
          const income = isIncome(r);
          const sub = [r.category, r.is_refund ? 'refund' : null, r.pending ? 'pending' : null].filter(Boolean).join(' · ');
          return (
            <Row
              key={r.id}
              first={i === 0}
              title={r.name}
              sub={sub}
              amount={-r.amount}
              signed
              tone={income ? 'income' : r.is_refund ? 'muted' : 'neutral'}
              spoken={`${r.name}, ${formatCurrency(Math.abs(r.amount))} ${income ? 'received' : r.is_refund ? 'refunded' : 'spent'}, ${sub}`}
              hint="Shows this merchant's transactions"
              onPress={() => open.merchant(r.name, { flow: income ? 'income' : 'spending' })}
            />
          );
        })}
        {day.expected.length > 0 ? (
          <Text style={[type.caption, styles.group, day.actual.length > 0 && styles.groupNext]}>Expected</Text>
        ) : null}
        {day.expected.map((e, i) => {
          const income = e.direction === 'in';
          return (
            <Row
              key={`${e.label}|${i}`}
              first={i === 0}
              title={e.label}
              amount={income ? e.amount : -e.amount}
              signed
              tone={income ? 'income' : 'neutral'}
              spoken={`${e.label}, expected ${income ? 'in' : 'out'} ${formatCurrency(e.amount)}`}
            />
          );
        })}
      </Card>
    </>
  );
}

function GridSkeleton() {
  return (
    <View accessible accessibilityLabel="Loading this month">
      <SkeletonBlock width={150} height={20} style={{ alignSelf: 'center', marginTop: space(3) }} />
      <SkeletonBlock height={48} style={{ marginTop: space(6) }} />
      <SkeletonBlock height={330} radius={16} style={{ marginTop: space(4) }} />
    </View>
  );
}

const useStyles = makeStyles(({ colors, type }) => ({
  head: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  month: { flex: 1, textAlign: 'center' },
  card: { marginTop: space(4) },
  note: { marginTop: space(3) },
  week: { flexDirection: 'row' },
  weekday: { ...type.caption, flex: 1, textAlign: 'center', letterSpacing: 0, marginBottom: space(1) },
  cell: { flex: 1, minHeight: layout.minTouch + 4 },
  day: {
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radius.sm,
    borderWidth: 1.5,
    borderColor: 'transparent',
  },
  today: { borderColor: colors.accent },
  on: { backgroundColor: colors.accentBg },
  number: { fontSize: 15, color: colors.text, fontVariant: ['tabular-nums'] },
  past: { color: colors.textMuted },
  strong: { fontWeight: '700', color: colors.text },
  marks: { flexDirection: 'row', alignItems: 'center', gap: 2, height: 8, marginTop: 3 },
  dot: { width: 6, height: 6, borderRadius: 3 },
  dash: { width: 9, height: 4, borderRadius: 2 },
  legend: { flexDirection: 'row', flexWrap: 'wrap', gap: space(3), marginTop: space(3) },
  legendItem: { flexDirection: 'row', alignItems: 'center', gap: space(1.5) },
  group: { paddingHorizontal: layout.cardPad, paddingTop: space(3) },
  groupNext: { borderTopWidth: 1, borderTopColor: colors.borderSubtle },
}));
