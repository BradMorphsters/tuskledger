/**
 * Performance: portfolio value, the gain on what has a known cost, value
 * over time, and the same by account.
 *
 * Value over time includes money paid in and taken out, so nothing here
 * calls a change in it a gain, and its line has a neutral colour.
 */
import { useCallback, useMemo, useState } from 'react';
import { Text, View } from 'react-native';
import { LineChart, type ScrubPoint } from '../charts';
import Card from '../components/Card';
import Chip from '../components/Chip';
import MaskedText from '../components/MaskedText';
import MoneyText from '../components/MoneyText';
import SectionHeader from '../components/SectionHeader';
import DocScreen from '../docs/DocScreen';
import { useDoc } from '../docs/store';
import { researchLine } from '../docs/summaries';
import type { InvestmentsDoc } from '../docs/types';
import { InvestingSkeleton, LinkRow, Note, taxSummary } from '../investing/parts';
import {
  cleanValues,
  type GainView,
  gainView,
  isPartial,
  sliceValues,
  valueRanges,
} from '../investing/view';
import { useAppNavigation } from '../navigation/types';
import { useMask } from '../privacy';
import { formatCurrency, formatCurrencyWhole, formatDelta, makeStyles, space, useTheme } from '../theme';
import { dateLabel, percent, type RangeKey, signedPercent } from '../wealth/math';
import Segmented from '../wealth/Segmented';

const CHART_HEIGHT = 150;

export default function PerformanceScreen() {
  return (
    <DocScreen title="Performance" doc="investments" skeleton={<InvestingSkeleton hero rows={[2, 2]} />}>
      {(data) => <Body data={data} />}
    </DocScreen>
  );
}

function Body({ data }: { data: InvestmentsDoc }) {
  const { type } = useTheme();
  const { totals, accounts } = data;
  return (
    <>
      <Text style={type.caption}>Portfolio value</Text>
      <MoneyText value={totals.value} size="hero" whole style={{ marginTop: space(1) }} />
      <TotalGain gain={gainView(totals.measured, totals)} empty={accounts.length === 0} />
      <ValueChart history={data.value_history} />
      {accounts.length > 0 ? (
        <>
          <SectionHeader label="By account" />
          <View style={{ gap: space(3) }}>
            {accounts.map((a) => (
              <AccountCard key={a.account_id} account={a} />
            ))}
          </View>
        </>
      ) : null}
      <Links data={data} />
    </>
  );
}

const gainLabel = (g: GainView) =>
  `${formatDelta(g.gain)}${g.pct == null ? '' : ` (${signedPercent(g.pct)})`} unrealized`;

const gainTone = (g: GainView) =>
  Math.round(g.gain) === 0 ? 'neutral' : g.gain > 0 ? 'income' : 'expense';

function TotalGain({ gain, empty }: { gain: GainView | null; empty: boolean }) {
  if (!gain) {
    return empty ? null : <Note>No holding reports what it cost, so there is no gain or loss to show.</Note>;
  }
  return (
    <>
      <Chip label={gainLabel(gain)} tone={gainTone(gain)} small money style={{ marginTop: space(2) }} />
      <Note>
        {isPartial(gain.coverage)
          ? `Unrealized gain or loss covers only the ${percent(gain.coverage)} of your investments with a known cost. Cash is left out.`
          : 'Unrealized gain or loss on holdings with a known cost. Cash is left out.'}
      </Note>
    </>
  );
}

function ValueChart({ history }: { history: InvestmentsDoc['value_history'] }) {
  const { colors, type } = useTheme();
  const styles = useStyles();
  const { hidden, mask } = useMask();
  const [wanted, setRange] = useState<RangeKey>('3M');
  const [scrub, setScrub] = useState<ScrubPoint | null>(null);

  const points = useMemo(() => cleanValues(history), [history]);
  const ranges = useMemo(() => valueRanges(points), [points]);
  const range = ranges.includes(wanted) ? wanted : ranges[ranges.length - 1];
  const data = useMemo(
    () => (range ? sliceValues(points, range).map((p) => ({ x: p.date, y: p.value })) : []),
    [points, range],
  );
  const formatValue = useCallback((v: number) => mask(formatCurrencyWhole(v)), [mask]);
  if (data.length < 2) return null;

  const first = data[0];
  const last = data[data.length - 1];
  const at = scrub ?? last;
  return (
    <>
      <SectionHeader label="Portfolio value over time" />
      <Card>
        <View style={styles.readout}>
          <Text style={[type.small, styles.readoutDate]}>{dateLabel(String(at.x))}</Text>
          <MoneyText value={at.y} size="title" whole />
        </View>
        <LineChart
          data={data}
          height={CHART_HEIGHT}
          color={colors.accent}
          scrubbable
          onScrub={setScrub}
          showEndDot
          surfaceColor={colors.surface}
          formatValue={formatValue}
          accessibilityLabel={
            hidden
              ? 'Portfolio value chart, amounts hidden'
              : `Portfolio value chart, deposits and withdrawals included, from ${formatValue(first.y)} on ${dateLabel(first.x)} to ${formatValue(last.y)} on ${dateLabel(last.x)}`
          }
          style={styles.chart}
        />
        <View style={styles.ends}>
          <Text style={type.small}>{dateLabel(first.x)}</Text>
          <Text style={type.small}>{dateLabel(last.x)}</Text>
        </View>
        {ranges.length > 1 && range ? (
          <Segmented
            options={ranges.map((r) => ({ key: r, label: r }))}
            value={range}
            onChange={setRange}
            style={{ marginTop: space(3) }}
          />
        ) : null}
      </Card>
      <Note>Deposits and withdrawals are included, so a rising line isn't the same as a gain.</Note>
    </>
  );
}

function AccountCard({ account: a }: { account: InvestmentsDoc['accounts'][number] }) {
  const { type } = useTheme();
  const styles = useStyles();
  const { say } = useMask();
  const gain = gainView(a.measured, a);
  const share = `${percent(a.share_pct / 100)} of portfolio`;
  const partial = gain && isPartial(gain.coverage)
    ? `Gain or loss covers ${percent(gain.coverage)} of this account's investments.`
    : null;
  const bank = a.institution && a.institution !== a.name ? a.institution : null;
  const manual = a.is_manual
    ? `Entered by hand${a.balance_as_of ? `, as of ${dateLabel(a.balance_as_of)}` : ''}`
    : null;
  const spoken = [
    a.name,
    bank,
    say(formatCurrency(a.value)),
    say(share),
    gain ? say(`${gain.gain < 0 ? 'down' : 'up'} ${formatCurrencyWhole(Math.abs(gain.gain))}${gain.pct == null ? '' : `, ${percent(Math.abs(gain.pct))}`}, unrealized`) : 'no known cost',
    partial ? say(partial) : null,
    manual,
  ].filter(Boolean).join(', ');
  return (
    <Card>
      <View accessible accessibilityLabel={spoken}>
        <View style={styles.accountTop}>
          <View style={styles.accountName}>
            <Text style={type.h2} numberOfLines={2}>{a.name}</Text>
            {bank ? <Text style={type.small} numberOfLines={1}>{bank}</Text> : null}
          </View>
          <MoneyText value={a.value} size="title" />
        </View>
        <View style={styles.accountFacts}>
          {gain ? (
            <Chip label={gainLabel(gain)} tone={gainTone(gain)} small money style={styles.gain} />
          ) : (
            <Text style={type.small}>No known cost</Text>
          )}
          <MaskedText style={[type.small, styles.share]}>{share}</MaskedText>
        </View>
        {partial ? <Note>{partial}</Note> : null}
        {manual ? <Note>{manual}</Note> : null}
      </View>
    </Card>
  );
}

function Links({ data }: { data: InvestmentsDoc }) {
  const navigation = useAppNavigation();
  const { data: research } = useDoc('research');
  const open = (route: 'TaxWatch' | 'Research') => {
    // A second tap during the slide would push the screen twice.
    if (navigation.isFocused()) navigation.push(route);
  };
  return (
    <>
      <SectionHeader label="More" />
      <Card padded={false}>
        <LinkRow label="Tax watch" summary={taxSummary(data)} onPress={() => open('TaxWatch')} />
        {research && research.counts.total > 0 ? (
          <LinkRow
            first={false}
            label="Research"
            summary={researchLine(research)}
            onPress={() => open('Research')}
          />
        ) : null}
      </Card>
    </>
  );
}

const useStyles = makeStyles(() => ({
  readout: { flexDirection: 'row', alignItems: 'baseline', justifyContent: 'space-between' },
  readoutDate: { fontVariant: ['tabular-nums'] },
  chart: { marginTop: space(3) },
  ends: { flexDirection: 'row', justifyContent: 'space-between', marginTop: space(1) },
  accountTop: { flexDirection: 'row', alignItems: 'flex-start' },
  accountName: { flex: 1, minWidth: 0, paddingRight: space(3) },
  accountFacts: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space(2),
    marginTop: space(2),
  },
  gain: { maxWidth: '100%' },
  share: { fontVariant: ['tabular-nums'] },
}));
