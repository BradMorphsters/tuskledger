/** The Recurring screen below its title. The numbers are in view.ts. */
import { useMemo, useState } from 'react';
import { Pressable, ScrollView, Text, View } from 'react-native';
import Card from '../components/Card';
import EmptyState from '../components/EmptyState';
import MaskedText from '../components/MaskedText';
import MoneyText from '../components/MoneyText';
import SectionHeader from '../components/SectionHeader';
import type { RecurringDoc, RecurringItem } from '../docs/types';
import { useMask } from '../privacy';
import { localToday } from '../spending/months';
import { formatCurrency, formatCurrencyWhole, formatDate, layout, makeStyles, space, useTheme } from '../theme';
import { Fold, Row, RowList } from './rows';
import ShareCard from './ShareCard';
import { useOpenMerchant } from './useOpenMerchant';
import { type PriceChange, recurringView } from './view';
import { cadenceLabel, relativeDay } from './when';

const HINT = "Shows this merchant's transactions";
const ROWS = 8;
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

export default function RecurringBody({ data }: { data: RecurringDoc }) {
  const { type } = useTheme();
  const { say } = useMask();
  const openMerchant = useOpenMerchant();
  const today = localToday();
  const v = useMemo(() => recurringView(data, today), [data, today]);
  const [showStopped, setShowStopped] = useState(false);

  if (v.empty) {
    return (
      <EmptyState
        title="Nothing recurring yet"
        message="Bills and subscriptions appear here once your laptop has seen them a few times."
      />
    );
  }

  const open = (i: RecurringItem) =>
    openMerchant({ name: i.merchant, date: i.last_date, amount: i.latest_amount, income: false });

  const itemRow = (i: RecurringItem, first: boolean) => {
    const next = i.next_date == null
      ? null
      : i.next_date < today
        ? `Expected ${formatDate(i.next_date)}, not seen yet`
        : `Next ${relativeDay(i.next_date, today)}`;
    // Monthly items already show what they cost a month.
    const each = i.cadence === 'monthly' ? null : `${formatCurrency(i.monthly_cost)}/mo`;
    const note = i.is_unusual ? `Last charge was ${formatCurrency(i.latest_amount)}` : null;
    return (
      <Row
        key={i.merchant}
        first={first}
        title={i.merchant}
        sub={[cadenceLabel(i.cadence), next].filter(Boolean).join(' · ')}
        note={note}
        amount={i.amount}
        side={each}
        spoken={[
          i.merchant, formatCurrency(i.amount), cadenceLabel(i.cadence), next,
          each && `${formatCurrency(i.monthly_cost)} a month on average`, note,
        ].filter(Boolean).join(', ')}
        hint={HINT}
        onPress={() => open(i)}
      />
    );
  };

  const changeRow = (c: PriceChange, first: boolean) => {
    const more = c.perMonth > 0;
    return (
      <Row
        key={c.item.merchant}
        first={first}
        title={c.item.merchant}
        sub={`${formatCurrency(c.from)} → ${formatCurrency(c.to)} · since ${formatDate(c.since)}`}
        amount={c.perMonth}
        signed
        tone={more ? 'neutral' : 'income'}
        side="a month"
        spoken={`${c.item.merchant} went from ${formatCurrency(c.from)} to ${formatCurrency(c.to)} on ${formatDate(c.since)}, ${formatCurrency(Math.abs(c.perMonth))} a month ${more ? 'more' : 'less'}`}
        hint={HINT}
        onPress={() => open(c.item)}
      />
    );
  };

  return (
    <View>
      <View
        accessible
        accessibilityLabel={say(
          `Recurring costs ${formatCurrencyWhole(v.monthly)} a month, ${formatCurrencyWhole(v.annual)} a year, across ${plural(v.activeCount, 'active item')}`,
        )}>
        <Text style={type.caption}>Active bills and subscriptions</Text>
        <MoneyText value={v.monthly} size="hero" whole />
        <MaskedText style={type.small}>
          a month · {formatCurrencyWhole(v.annual)} a year · {plural(v.activeCount, 'item')}
        </MaskedText>
      </View>
      {v.stoppedMonthly >= 0.5 ? (
        <MaskedText style={[type.small, { marginTop: space(1) }]}>
          Leaves out {formatCurrencyWhole(v.stoppedMonthly)} a month that looks stopped.
        </MaskedText>
      ) : null}

      {v.soon.length > 0 ? <Soon items={v.soon} total={v.soonTotal} today={today} onOpen={open} /> : null}

      {v.changes.length > 0 ? (
        <>
          <SectionHeader label="Price changes" />
          <RowList items={v.changes} limit={5} render={changeRow} />
        </>
      ) : null}

      {v.shares.length > 1 ? (
        <>
          <SectionHeader label="Where it goes" />
          <ShareCard shares={v.shares} />
        </>
      ) : null}

      {v.groups.map((g) => (
        <View key={g.key}>
          <SectionHeader
            label={g.title}
            right={<MaskedText style={type.small}>{formatCurrencyWhole(g.monthly)}/mo</MaskedText>}
          />
          <RowList items={g.items} limit={ROWS} render={itemRow} />
        </View>
      ))}

      {v.stopped.length > 0 ? (
        <>
          <SectionHeader label="Stopped or irregular" />
          <Card padded={false}>
            <Fold
              top={false}
              label={showStopped ? 'Hide' : `Show ${plural(v.stopped.length, 'item')}`}
              expanded={showStopped}
              onToggle={() => setShowStopped(!showStopped)}
            />
            {showStopped ? v.stopped.map((i) => {
              const sub = `${cadenceLabel(i.cadence)} · last seen ${formatDate(i.last_date)}, ${i.last_date.slice(0, 4)}`;
              return (
                <Row
                  key={i.merchant}
                  title={i.merchant}
                  sub={sub}
                  amount={i.amount}
                  tone="muted"
                  spoken={`${i.merchant}, ${formatCurrency(i.amount)}, ${sub}`}
                  hint={HINT}
                  onPress={() => open(i)}
                />
              );
            }) : null}
          </Card>
        </>
      ) : null}
    </View>
  );
}

/** The next seven days, side by side. Runs off the edge to invite a swipe. */
function Soon({ items, total, today, onOpen }: {
  items: RecurringItem[];
  total: number;
  today: string;
  onOpen(i: RecurringItem): void;
}) {
  const { type } = useTheme();
  const styles = useStyles();
  return (
    <>
      <SectionHeader
        label="Next 7 days"
        right={<MaskedText style={type.small}>{formatCurrencyWhole(total)}</MaskedText>}
      />
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        style={styles.strip}
        contentContainerStyle={styles.stripContent}>
        {items.map((i) => (
          <SoonTile key={i.merchant} item={i} today={today} onOpen={onOpen} />
        ))}
      </ScrollView>
    </>
  );
}

function SoonTile({ item, today, onOpen }: {
  item: RecurringItem;
  today: string;
  onOpen(i: RecurringItem): void;
}) {
  const { type } = useTheme();
  const styles = useStyles();
  const { say } = useMask();
  const when = relativeDay(item.next_date ?? today, today);
  return (
    <Pressable
      onPress={() => onOpen(item)}
      accessibilityRole="button"
      accessibilityLabel={say(`${item.merchant}, ${formatCurrency(item.amount)}, expected ${when}`)}
      accessibilityHint={HINT}
      style={({ pressed }) => [styles.tile, pressed && { opacity: 0.6 }]}>
      <Text style={[type.small, styles.when]} numberOfLines={1}>{when}</Text>
      <Text style={type.body} numberOfLines={1}>{item.merchant}</Text>
      <MoneyText value={item.amount} style={styles.tileAmount} />
    </Pressable>
  );
}

const useStyles = makeStyles(({ colors }) => ({
  strip: { marginHorizontal: -layout.screenPad },
  stripContent: { paddingHorizontal: layout.screenPad, gap: space(2.5) },
  tile: {
    width: 148,
    padding: space(3),
    borderRadius: layout.cardRadius,
    borderWidth: 1,
    borderColor: colors.borderSubtle,
    backgroundColor: colors.surface,
  },
  when: { color: colors.accent, fontWeight: '600' },
  tileAmount: { fontWeight: '600', marginTop: space(1) },
}));
