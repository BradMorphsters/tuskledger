/** The next few bills with how soon each is due. Hidden when there are none. */
import { memo, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import Card from '../components/Card';
import Chip from '../components/Chip';
import MoneyText from '../components/MoneyText';
import SectionHeader from '../components/SectionHeader';
import type { HomeBill } from '../db/homeQueries';
import { useMask } from '../privacy';
import { formatCurrency, formatDate, layout, makeStyles, space, useTheme } from '../theme';
import { THRESHOLDS } from './attention';
import { BILL_ROWS, ExpandRow } from './parts';

/**
 * What the chip says. A payment the laptop has seen comes first. Without
 * one a past date only means "was due": it may well have been paid.
 */
function status({ days_until: days, payment }: HomeBill): {
  label: string;
  tone: 'expense' | 'warning' | 'neutral';
  paid?: boolean;
} {
  if (payment?.status === 'paid') return { label: '✓ Paid', tone: 'neutral', paid: true };
  if (payment?.status === 'minimum_met') return { label: '✓ Minimum paid', tone: 'neutral', paid: true };
  if (payment?.status === 'partial') {
    return { label: 'Partly paid', tone: days <= THRESHOLDS.billSoonDays ? 'warning' : 'neutral', paid: true };
  }
  const label =
    days < 0 ? `was due ${-days}d ago` : days === 0 ? 'today' : days === 1 ? 'tomorrow' : `in ${days}d`;
  const tone =
    days <= THRESHOLDS.billUrgentDays ? 'expense' : days <= THRESHOLDS.billSoonDays ? 'warning' : 'neutral';
  return { label, tone };
}

function BillsCard({ bills, onOpen }: { bills: HomeBill[]; onOpen: (accountId: number) => void }) {
  const [expanded, setExpanded] = useState(false);
  if (bills.length === 0) return null;
  return (
    <>
      <SectionHeader label="Upcoming bills" />
      <Card padded={false}>
        {(expanded ? bills : bills.slice(0, BILL_ROWS)).map((b, i) => (
          <Row key={b.id} bill={b} first={i === 0} onOpen={onOpen} />
        ))}
        {bills.length > BILL_ROWS && (
          <ExpandRow count={bills.length} expanded={expanded} onToggle={() => setExpanded((e) => !e)} />
        )}
      </Card>
    </>
  );
}

export default memo(BillsCard);

function Row({ bill, first, onOpen }: { bill: HomeBill; first: boolean; onOpen: (accountId: number) => void }) {
  const { type } = useTheme();
  const styles = useStyles();
  const { say } = useMask();
  const { label, tone, paid } = status(bill);
  const kind = bill.kind === 'mortgage' ? 'Mortgage' : bill.kind === 'credit_card' ? 'Card payment' : 'Bill';
  const amount = bill.amount != null ? say(formatCurrency(bill.amount)) : 'amount unknown';
  const spokenDue =
    bill.days_until < 0 ? `was due ${formatDate(bill.due_date)}` : `due ${formatDate(bill.due_date)}`;
  return (
    <Pressable
      onPress={() => onOpen(bill.account_id)}
      accessibilityRole="button"
      accessibilityLabel={`${bill.account_name}, ${kind}, ${amount}, ${spokenDue}${paid ? `, ${label.replace('✓ ', '').toLowerCase()}` : ''}`}
      accessibilityHint="Shows this account's transactions"
      style={({ pressed }) => [styles.row, !first && styles.divider, pressed && styles.pressed]}>
      <View style={styles.text}>
        <Text style={type.body} numberOfLines={1}>
          {bill.account_name}
        </Text>
        <Text style={type.small} numberOfLines={1}>
          {kind} · {formatDate(bill.due_date)}
        </Text>
      </View>
      <View style={styles.right}>
        <MoneyText value={bill.amount} />
        <Chip label={label} tone={tone} small style={styles.chip} />
      </View>
    </Pressable>
  );
}

const useStyles = makeStyles(({ colors }) => ({
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space(3),
    paddingHorizontal: layout.cardPad,
    paddingVertical: space(3),
  },
  divider: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border },
  pressed: { opacity: 0.6 },
  text: { flex: 1, minWidth: 0 },
  right: { alignItems: 'flex-end' },
  chip: { alignSelf: 'flex-end', marginTop: space(1) },
}));
