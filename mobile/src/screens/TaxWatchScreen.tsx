/**
 * Tax watch: this year's realized gains and losses, an estimate of the tax
 * on them, and the open wash-sale windows. States facts; suggests no trades.
 *
 * The estimate never appears without the tax rates behind it, and says when
 * they are the laptop's defaults rather than the owner's.
 */
import { StyleSheet, Text, View } from 'react-native';
import Card from '../components/Card';
import Chip from '../components/Chip';
import MaskedText from '../components/MaskedText';
import SectionHeader from '../components/SectionHeader';
import DocScreen from '../docs/DocScreen';
import type { TaxWatch } from '../docs/types';
import { InvestingSkeleton, MoneyRow, Note } from '../investing/parts';
import {
  daysText, taxEstimateNote, taxRatesText, taxScopeNote, type WatchItem, watchHeadline, watchItems, watchReason,
} from '../investing/view';
import { useMask } from '../privacy';
import { localToday } from '../spending/months';
import { formatCurrencyWhole, layout, makeStyles, space, useTheme } from '../theme';
import { dateLabel } from '../wealth/math';

export default function TaxWatchScreen() {
  return (
    <DocScreen title="Tax watch" doc="investments" skeleton={<InvestingSkeleton rows={[3, 3, 3]} />}>
      {(data) => <Body tax={data.tax} />}
    </DocScreen>
  );
}

function Body({ tax }: { tax: TaxWatch }) {
  const items = watchItems(tax, localToday());
  return (
    <>
      <Realized tax={tax} />
      <SectionHeader label="Wash-sale watch" />
      <Card padded={false}>
        {items.length === 0 ? (
          <Quiet text="No wash-sale windows are open." />
        ) : (
          items.map((w, i) => <WatchRow key={`${w.kind}:${w.ticker}`} item={w} first={i === 0} />)
        )}
      </Card>
      <Note>
        A wash sale is selling at a loss and buying the same investment within 30 days before or after. The loss can't be deducted then; it is usually added to the cost of the new shares.
      </Note>
      <DataNotes tax={tax} />
      <Note>For information only. This isn't tax advice.</Note>
    </>
  );
}

function Realized({ tax }: { tax: TaxWatch }) {
  const r = tax.realized;
  if (r.match_count === 0) {
    return (
      <>
        <SectionHeader label={`Realized in ${tax.year}`} topGap={false} />
        <Card padded={false}>
          <Quiet text={`No sales recorded in ${tax.year}.`} />
        </Card>
      </>
    );
  }
  const saves = tax.estimated_tax < 0;
  const scope = taxScopeNote(tax);
  return (
    <>
      <SectionHeader label={`Realized in ${tax.year}`} topGap={false} />
      <Card padded={false}>
        <MoneyRow first strong label="Net realized" value={r.net_realized} />
      </Card>
      <View style={{ gap: space(3), marginTop: space(3) }}>
        <Card padded={false}>
          <MoneyRow first strong label="Short-term" note="Held a year or less" value={r.st_net} />
          <MoneyRow label="Gains" value={r.st_gain} />
          <MoneyRow label="Losses" value={r.st_loss} />
        </Card>
        <Card padded={false}>
          <MoneyRow first strong label="Long-term" note="Held more than a year" value={r.lt_net} />
          <MoneyRow label="Gains" value={r.lt_gain} />
          <MoneyRow label="Losses" value={r.lt_loss} />
        </Card>
      </View>
      {scope ? <Note>{scope}</Note> : null}
      {r.wash_sale_disallowed > 0 ? (
        <Note>
          {`Losses leave out ${formatCurrencyWhole(r.wash_sale_disallowed)} that the wash-sale rule disallowed.`}
        </Note>
      ) : null}

      <SectionHeader label="Estimated tax" />
      <Card padded={false}>
        <MoneyRow
          first
          strong
          signed={false}
          label={saves ? 'Could lower other tax by' : 'On these sales'}
          note={taxEstimateNote(tax)}
          value={Math.abs(tax.estimated_tax)}
        />
        <CardNote text={taxRatesText(tax)} />
      </Card>
      {tax.loss_carryover < 0 ? (
        <Note>
          {`${formatCurrencyWhole(Math.abs(tax.loss_carryover))} of the loss is over the yearly limit and carries into later years.`}
        </Note>
      ) : null}
    </>
  );
}

function CardNote({ text }: { text: string }) {
  const { type } = useTheme();
  const styles = useStyles();
  return <MaskedText style={[type.small, styles.cardNote]}>{text}</MaskedText>;
}

function Quiet({ text }: { text: string }) {
  const { type } = useTheme();
  return <Text style={[type.small, { padding: layout.cardPad }]}>{text}</Text>;
}

function WatchRow({ item, first }: { item: WatchItem; first: boolean }) {
  const { type } = useTheme();
  const styles = useStyles();
  const { say } = useMask();
  const headline = watchHeadline(item, dateLabel);
  const reason = watchReason(item, dateLabel);
  const loss = `${item.kind === 'rebuy' ? 'Loss' : 'Unrealized loss'} ${formatCurrencyWhole(item.loss)}`;
  const facts = [loss, ...item.accounts].join(' · ');
  return (
    <View
      accessible
      accessibilityLabel={`${item.ticker}. ${headline}, ${daysText(item.daysLeft)}. ${reason} ${say(facts)}`}
      style={[styles.watch, !first && styles.divider]}>
      <View style={styles.watchTop}>
        <Text style={[type.h2, styles.ticker]}>{item.ticker}</Text>
        <Chip label={daysText(item.daysLeft)} small />
      </View>
      <Text style={[type.body, styles.headline]}>{headline}</Text>
      <Text style={type.small}>{reason}</Text>
      <MaskedText style={[type.small, { marginTop: space(1) }]}>{facts}</MaskedText>
    </View>
  );
}

/** What could make the lists or the totals wrong. Hidden when nothing does. */
function DataNotes({ tax }: { tax: TaxWatch }) {
  const lag = tax.data_lag ?? [];
  const end = tax.year_end;
  const today = localToday();
  const notes = [
    ...lag.map((d) =>
      d.trades_through
        ? `${d.account_name} has reported trades only through ${dateLabel(d.trades_through)}, so newer sales may be missing.`
        : `${d.account_name} hasn't reported any trades, so its sales are missing.`,
    ),
    tax.unmatched_sells > 0
      ? `${tax.unmatched_sells === 1 ? '1 sale has' : `${tax.unmatched_sells} sales have`} no matching purchase and ${tax.unmatched_sells === 1 ? 'is' : 'are'} counted as all gain, so gains and tax may read too high.`
      : null,
    end && end.last_day_to_realize >= today
      ? `Sales through ${dateLabel(end.last_day_to_realize)} count toward ${end.year}.`
      : null,
  ].filter((n) => n !== null);
  if (notes.length === 0) return null;
  return (
    <>
      <SectionHeader label="Good to know" />
      <Card>
        <View style={{ gap: space(2) }}>
          {notes.map((n) => (
            <NoteLine key={n} text={n} />
          ))}
        </View>
      </Card>
    </>
  );
}

function NoteLine({ text }: { text: string }) {
  const { type } = useTheme();
  return <Text style={type.small}>{text}</Text>;
}

const useStyles = makeStyles(({ colors }) => ({
  divider: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border },
  cardNote: { paddingHorizontal: layout.cardPad, paddingBottom: space(3) },
  watch: { paddingHorizontal: layout.cardPad, paddingVertical: space(3) },
  watchTop: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  ticker: { flex: 1, minWidth: 0, paddingRight: space(3) },
  headline: { marginTop: space(1), marginBottom: 2 },
}));
