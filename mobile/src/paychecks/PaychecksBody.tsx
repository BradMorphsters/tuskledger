/** The Paychecks screen below its title. The numbers are in view.ts. */
import { useMemo } from 'react';
import { Text, View } from 'react-native';
import Card from '../components/Card';
import Chip from '../components/Chip';
import EmptyState from '../components/EmptyState';
import MaskedText from '../components/MaskedText';
import MoneyText from '../components/MoneyText';
import SectionHeader from '../components/SectionHeader';
import type { Earner, PaychecksDoc } from '../docs/types';
import { monthYear } from '../format/dates';
import { useMask } from '../privacy';
import { Row, RowList, Stats } from '../recurring/rows';
import { useOpenMerchant } from '../recurring/useOpenMerchant';
import { cadenceLabel, relativeDay } from '../recurring/when';
import { localToday } from '../spending/months';
import {
  formatCurrency, formatCurrencyWhole, formatDate, formatDayLabel, formatDelta, makeStyles, space, useTheme,
} from '../theme';
import MonthsCard from './MonthsCard';
import { paychecksView, type PaychecksView } from './view';

const HINT = "Shows this payer's deposits";

export default function PaychecksBody({ data }: { data: PaychecksDoc }) {
  const openMerchant = useOpenMerchant();
  const today = localToday();
  const v = useMemo(() => paychecksView(data, today), [data, today]);
  const several = data.earners.filter((e) => e.status !== 'ended').length > 1;

  if (v.empty) {
    return (
      <EmptyState
        title="No paychecks found yet"
        message="Once your laptop has seen two or three paydays, the schedule appears here."
      />
    );
  }
  return (
    <View>
      {data.earners.length > 0 ? <NextPayday next={v.next} today={today} /> : null}

      {data.earners.map((e, i) => (
        <View key={e.key}>
          {i === 0 ? <SectionHeader label={data.earners.length > 1 ? 'Who gets paid' : 'Schedule'} /> : null}
          <EarnerCard earner={e} today={today} first={i === 0} />
        </View>
      ))}

      {v.bars.length > 0 ? (
        <>
          <SectionHeader label="By month" />
          <MonthsCard bars={v.bars} oneEarner={!several} />
        </>
      ) : null}

      {v.upcoming.length > 0 ? (
        <>
          <SectionHeader label="Next 90 days" />
          <RowList
            items={v.upcoming}
            limit={6}
            render={(p, first) => (
              <Row
                key={`${p.date}|${p.earner}`}
                first={first}
                title={formatDayLabel(p.date)}
                sub={[p.name, p.is_extra ? 'extra paycheck this month' : null].filter(Boolean).join(' · ')}
                amount={p.amount}
                side={relativeDay(p.date, today)}
                spoken={`${formatDayLabel(p.date)}, ${relativeDay(p.date, today)}, ${p.name}, expected ${formatCurrency(p.amount)}${p.is_extra ? ', extra paycheck this month' : ''}`}
              />
            )}
          />
        </>
      ) : null}

      {v.recent.length > 0 ? (
        <>
          <SectionHeader label="Recent paychecks" />
          <RowList
            items={v.recent}
            limit={6}
            render={(r, first) => {
              const usual = r.variance == null ? null : `${formatDelta(r.variance)} vs usual`;
              return (
                <Row
                  key={`${r.date}|${r.earner}|${r.amount}`}
                  first={first}
                  title={r.name}
                  sub={formatDayLabel(r.date)}
                  amount={r.amount}
                  tone="income"
                  side={usual}
                  spoken={[
                    r.name, formatDayLabel(r.date), formatCurrency(r.amount),
                    r.variance == null
                      ? 'the usual amount'
                      : `${formatCurrencyWhole(Math.abs(r.variance))} ${r.variance > 0 ? 'more' : 'less'} than usual`,
                  ].join(', ')}
                  hint={HINT}
                  onPress={() => openMerchant({ name: r.payer, date: r.date, amount: r.amount, income: true })}
                />
              );
            }}
          />
        </>
      ) : null}

      {data.other_income.length > 0 ? (
        <>
          <SectionHeader label="Other income" />
          <RowList
            items={data.other_income}
            limit={5}
            render={(o, first) => {
              const sub = `${cadenceLabel(o.cadence)}, roughly · last ${formatDate(o.last_date)}`;
              return (
                <Row
                  key={`${o.payer}|${o.cadence}`}
                  first={first}
                  title={o.payer}
                  sub={sub}
                  amount={o.typical_amount}
                  side={o.cadence === 'monthly' ? null : `${formatCurrency(o.monthly)}/mo`}
                  spoken={`${o.payer}, about ${formatCurrency(o.typical_amount)}, ${sub}`}
                  hint={HINT}
                  onPress={() => openMerchant({ name: o.payer, date: o.last_date, amount: o.typical_amount, income: true })}
                />
              );
            }}
          />
        </>
      ) : null}
    </View>
  );
}

function NextPayday({ next, today }: { next: PaychecksView['next']; today: string }) {
  const { type } = useTheme();
  const { say } = useMask();
  if (!next) {
    return <Text style={type.small}>No payday expected in the next 90 days.</Text>;
  }
  const who = next.pays.map((p) => p.name).join(' and ');
  const when = `${formatDayLabel(next.date)} · ${relativeDay(next.date, today)}`;
  const line = next.date === today ? 'Today' : when;
  return (
    <View accessible accessibilityLabel={say(`Next paycheck, ${who}, about ${formatCurrencyWhole(next.total)}, ${line}`)}>
      <Text style={type.caption}>Next paycheck</Text>
      <MoneyText value={next.total} size="hero" whole />
      <Text style={type.body}>{line}</Text>
      <Text style={type.small}>{`${who} · typical take-home`}</Text>
    </View>
  );
}

const STATUS = {
  on_track: null,
  late: { label: 'Not seen yet', tone: 'warning' },
  ended: { label: 'Ended', tone: 'neutral' },
} as const;

function EarnerCard({ earner: e, today, first }: { earner: Earner; today: string; first: boolean }) {
  const { type } = useTheme();
  const styles = useStyles();
  const status = STATUS[e.status];
  const latestBonus = e.bonuses.reduce<Earner['bonuses'][number] | null>((m, b) => (m && m.date >= b.date ? m : b), null);
  return (
    <Card style={first ? undefined : styles.next}>
      <View style={styles.top}>
        <View style={styles.who}>
          <Text style={type.h2}>{e.name}</Text>
          <Text style={type.small}>{e.schedule_label || cadenceLabel(e.cadence)}</Text>
          {e.payer !== e.name ? <Text style={type.small}>{e.payer}</Text> : null}
        </View>
        {status ? <Chip label={status.label} tone={status.tone} small /> : null}
      </View>
      {e.status === 'late' && e.expected_missed ? (
        <Text style={[type.small, styles.line]}>
          {`Expected ${formatDate(e.expected_missed)}. The deposit hasn't reached your laptop.`}
        </Text>
      ) : null}
      <Stats
        items={[
          { label: 'Typical', value: e.typical_net },
          { label: 'Last received', value: e.last_amount, detail: formatDate(e.last_paid) },
          { label: 'Average month', value: e.monthly },
        ]}
      />
      {e.status !== 'ended' && e.next_date && e.next_date >= today ? (
        <Text style={[type.small, styles.line]}>{`Next ${formatDate(e.next_date)}, ${relativeDay(e.next_date, today)}`}</Text>
      ) : null}
      {e.change ? (
        <MaskedText style={[type.small, styles.line]}>
          {`${e.change.direction === 'up' ? 'Up' : 'Down'} ${Math.abs(e.change.pct).toFixed(1)}% from ${formatCurrency(e.change.previous_per_check)}${e.change.since ? ` since ${monthYear(e.change.since)}` : ''}`}
        </MaskedText>
      ) : null}
      {latestBonus ? (
        <MaskedText style={[type.small, styles.line]}>
          {`Outside regular pay: ${formatCurrency(latestBonus.amount)} on ${formatDate(latestBonus.date)}`}
        </MaskedText>
      ) : null}
    </Card>
  );
}

const useStyles = makeStyles(() => ({
  next: { marginTop: space(3) },
  top: { flexDirection: 'row', alignItems: 'flex-start', gap: space(3) },
  who: { flex: 1, minWidth: 0, gap: 2 },
  line: { marginTop: space(3) },
}));
