/** The projected balance: a headline, the line, and what moves it. */
import { useCallback, useMemo, useState } from 'react';
import { Text, View } from 'react-native';
import { LineChart, type ScrubPoint } from '../charts';
import { useChartWidth } from '../charts/useChartWidth';
import Card from '../components/Card';
import EmptyState from '../components/EmptyState';
import MaskedText from '../components/MaskedText';
import MoneyText from '../components/MoneyText';
import SectionHeader from '../components/SectionHeader';
import type { CashFlowDoc, ForecastEvent } from '../docs/types';
import { useMask } from '../privacy';
import { Fold, Row, Stats } from '../recurring/rows';
import { relativeDay } from '../recurring/when';
import {
  formatCurrency, formatCurrencyWhole, formatDate, formatDayLabel, layout, makeStyles, maxDisplayFontScale, space,
  useTheme,
} from '../theme';
import { deviceFirstWeekday } from './deviceWeek';
import { type ForecastView, forecastView, markerAt, type Week } from './forecast';

const HEIGHT = 170;
const CALLOUT_W = 190;
const WEEKS = 3;

export default function ForecastPane({ data, today }: { data: CashFlowDoc; today: string }) {
  const { type } = useTheme();
  const v = useMemo(() => forecastView(data, today, deviceFirstWeekday()), [data, today]);
  const [all, setAll] = useState(false);

  if (v.points.length < 2) {
    return <EmptyState title="No forecast for today" message="Pull down to sync a new one from your laptop." />;
  }
  // A button that reveals a single week would take its place.
  const cut = v.weeks.length > WEEKS + 1;
  const shown = all || !cut ? v.weeks : v.weeks.slice(0, WEEKS);
  const daily = data.forecast.everyday_spend_per_day;
  return (
    <View>
      <Hero v={v} today={today} />
      <Card style={{ marginTop: space(4) }}>
        <MaskedText style={type.small}>
          {daily > 0
            ? `Counts known bills, paychecks and about ${formatCurrencyWhole(daily)} a day of everyday spending (${lowerFirst(data.forecast.everyday_spend_basis)}).`
            : 'Counts known bills and paychecks. There is no history yet to estimate everyday spending.'}
        </MaskedText>
        <Stats
          items={[
            { label: v.fresh ? 'Cash now' : 'Today, projected', value: v.start },
            { label: 'Coming in', value: v.totalIn, tone: 'income' },
            { label: 'Going out', value: v.totalOut },
          ]}
        />
      </Card>
      {v.weeks.length === 0 ? (
        <Text style={[type.small, { marginTop: space(4) }]}>No dated bills or paychecks in this period.</Text>
      ) : null}
      {shown.map((w) => <WeekCard key={w.start} week={w} />)}
      {cut ? (
        <View style={{ marginTop: space(4) }}>
          <Card padded={false}>
            <Fold
              top={false}
              label={all ? 'Show fewer weeks' : `Show all ${v.weeks.length} weeks`}
              expanded={all}
              onToggle={() => setAll(!all)}
            />
          </Card>
        </View>
      ) : null}
    </View>
  );
}

const lowerFirst = (s: string) => s.charAt(0).toLowerCase() + s.slice(1);

/** Its own component, so scrubbing re-renders only this. */
function Hero({ v, today }: { v: ForecastView; today: string }) {
  const { colors, type } = useTheme();
  const styles = useStyles();
  const { hidden, mask, say } = useMask();
  const [scrub, setScrub] = useState<ScrubPoint | null>(null);
  const [width, onLayout] = useChartWidth();
  const formatValue = useCallback((n: number) => mask(formatCurrencyWhole(n)), [mask]);
  const { points, low, end } = v;
  const line = useMemo(() => points.map((p) => ({ x: p.date, y: p.balance })), [points]);
  // Only when the line crosses it; otherwise zero would flatten the chart.
  const zero = useMemo(() => {
    const above = points.some((p) => p.balance > 0);
    return above && v.negative
      ? [{ x: points[0].date, y: 0 }, { x: points[points.length - 1].date, y: 0 }]
      : undefined;
  }, [points, v.negative]);
  const mark = low ? markerAt(points, low.date, width, HEIGHT) : null;
  const danger = v.negative ? colors.warning : colors.text;
  const last = end ?? points[points.length - 1];

  const head = scrub
    ? { label: `Projected ${formatDate(String(scrub.x))}`, value: scrub.y, sub: relativeDay(String(scrub.x), today) }
    : low
      ? {
          label: 'Lowest point',
          value: low.balance,
          sub: `${formatDate(low.date)}, ${relativeDay(low.date, today)} · ${formatCurrencyWhole(-low.delta)} less than today`,
        }
      : {
          label: `Projected ${formatDate(last.date)}`,
          value: last.balance,
          sub: "Never drops below today's balance",
        };
  const spoken = low
    ? `lowest ${formatCurrencyWhole(low.balance)} on ${formatDate(low.date)}`
    : 'never below where it starts';

  return (
    <View>
      <View accessible accessibilityLabel={say(`${head.label}, ${formatCurrencyWhole(head.value)}. ${head.sub}`)}>
        <Text style={type.caption}>{head.label}</Text>
        <MoneyText value={head.value} size="hero" whole style={head.value < 0 ? { color: colors.warning } : undefined} />
        <MaskedText style={[type.small, styles.sub]}>{head.sub}</MaskedText>
      </View>
      <View style={styles.bleed} onLayout={onLayout}>
        <LineChart
          data={line}
          height={HEIGHT}
          baseline={zero}
          baselineColor={colors.warning}
          scrubbable
          onScrub={setScrub}
          surfaceColor={colors.bg}
          formatValue={formatValue}
          accessibilityLabel={
            hidden
              ? 'Projected balance chart, amounts hidden'
              : `Projected balance chart, from ${formatCurrencyWhole(points[0].balance)} on ${formatDate(points[0].date)} to ${formatCurrencyWhole(last.balance)} on ${formatDate(last.date)}, ${spoken}`
          }
        />
        {mark && low ? (
          // Spoken with the chart already.
          <View
            pointerEvents="none"
            accessibilityElementsHidden
            importantForAccessibility="no-hide-descendants"
            style={styles.overlay}>
            <View style={[styles.stem, { left: mark.x, top: mark.y, height: HEIGHT - mark.y, backgroundColor: danger }]} />
            <View style={[styles.dot, { left: mark.x - 6, top: mark.y - 6, borderColor: danger }]} />
            <View style={[styles.callout, { left: clamp(mark.x - CALLOUT_W / 2, 8, width - CALLOUT_W - 8) }]}>
              <MaskedText
                style={[styles.calloutText, { color: danger }]}
                numberOfLines={1}
                maxFontSizeMultiplier={maxDisplayFontScale}>
                {`Low ${formatCurrencyWhole(low.balance)} · ${formatDate(low.date)}`}
              </MaskedText>
            </View>
          </View>
        ) : null}
      </View>
      <View style={[styles.axis, mark ? styles.axisLow : null]}>
        <Text style={type.small} maxFontSizeMultiplier={maxDisplayFontScale}>
          {points[0].date === today ? 'Today' : formatDate(points[0].date)}
        </Text>
        <Text style={type.small} maxFontSizeMultiplier={maxDisplayFontScale}>{formatDate(last.date)}</Text>
      </View>
    </View>
  );
}

const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, n));

function WeekCard({ week }: { week: Week }) {
  const { type } = useTheme();
  return (
    <>
      <SectionHeader
        label={week.label}
        right={week.balance != null && week.balanceOn != null ? (
          <MaskedText style={type.small}>
            {`${formatCurrencyWhole(week.balance)} by ${formatDate(week.balanceOn)}`}
          </MaskedText>
        ) : undefined}
      />
      <Card padded={false}>
        {week.events.map((e, i) => <EventRow key={`${e.date}|${e.label}|${i}`} event={e} first={i === 0} />)}
      </Card>
    </>
  );
}

function EventRow({ event: e, first }: { event: ForecastEvent; first: boolean }) {
  const income = e.direction === 'in';
  const day = formatDayLabel(e.date);
  return (
    <Row
      first={first}
      title={e.label}
      sub={[day, e.category].filter(Boolean).join(' · ')}
      amount={income ? e.amount : -e.amount}
      signed
      tone={income ? 'income' : 'neutral'}
      spoken={`${e.label}, expected ${income ? 'in' : 'out'} ${formatCurrency(e.amount)}, ${day}`}
    />
  );
}

const useStyles = makeStyles(({ colors }) => ({
  sub: { fontVariant: ['tabular-nums'] },
  bleed: { marginTop: space(3), marginHorizontal: -layout.screenPad },
  overlay: { position: 'absolute', left: 0, right: 0, top: 0, height: HEIGHT },
  stem: { position: 'absolute', width: 1, opacity: 0.5 },
  dot: {
    position: 'absolute',
    width: 12,
    height: 12,
    borderRadius: 6,
    borderWidth: 3,
    backgroundColor: colors.bg,
  },
  callout: { position: 'absolute', top: HEIGHT + 2, width: CALLOUT_W, alignItems: 'center' },
  calloutText: { fontSize: 13, lineHeight: 18, fontWeight: '700', fontVariant: ['tabular-nums'] },
  axis: { flexDirection: 'row', justifyContent: 'space-between', marginTop: space(1) },
  axisLow: { marginTop: space(7) },
}));
