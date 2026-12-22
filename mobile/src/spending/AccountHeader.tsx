/**
 * Shown above the list while it is limited to one account: who holds it,
 * the balance, this month's flow and how fresh it is. The account's filter
 * chip is what removes it.
 */
import { Text, View } from 'react-native';
import Card from '../components/Card';
import MaskedText from '../components/MaskedText';
import type { AccountDetail } from '../db/queries';
import { monthYear } from '../format/dates';
import { formatCurrency, formatRelative, layout, makeStyles, maxDisplayFontScale, space, useTheme } from '../theme';

const LIABILITY_TYPES = new Set(['credit', 'loan']);

export default function AccountHeader({ account }: { account: AccountDetail }) {
  const { colors, type } = useTheme();
  const styles = useStyles();
  const liability = LIABILITY_TYPES.has((account.type || '').toLowerCase());
  const closed = account.status === 'closed';
  // As in AccountRow: minus while money is owed, plus when overpaid.
  const signed = liability && !closed ? -account.current_balance : account.current_balance;
  const owes = liability && !closed && signed < 0;
  const overpaid = liability && !closed && signed > 0;
  const sub = [
    account.institution_name,
    account.mask ? `····${account.mask}` : null,
    closed ? `Closed ${monthYear(account.closed_at)}`.trim() : `Updated ${formatRelative(account.updated_at)}`,
  ].filter(Boolean).join(' · ');
  const showAvailable = !closed && !liability && account.available_balance != null
    && Math.abs(account.available_balance - account.current_balance) >= 1;
  return (
    <Card style={styles.card}>
      <Text style={type.h2} numberOfLines={1}>{account.label}</Text>
      <Text style={[type.small, styles.sub]} numberOfLines={1}>{sub}</Text>
      <View style={styles.stats}>
        <View style={styles.balanceCell}>
          <Text style={type.small}>{closed ? 'Final balance' : overpaid ? 'In credit' : liability ? 'Owed' : 'Balance'}</Text>
          <MaskedText
            style={[styles.balance, { color: owes ? colors.expense : colors.text }]}
            numberOfLines={1}
            adjustsFontSizeToFit
            maxFontSizeMultiplier={maxDisplayFontScale}>
            {signed < 0 ? '−' : overpaid ? '+' : ''}{formatCurrency(Math.abs(signed))}
          </MaskedText>
          {showAvailable ? (
            <MaskedText style={type.small}>{formatCurrency(account.available_balance)} available</MaskedText>
          ) : null}
        </View>
        <Flow label="In this month" text={`+${formatCurrency(account.month_in)}`} color={colors.income} />
        <Flow label="Out this month" text={formatCurrency(account.month_out)} color={colors.text} />
      </View>
      {account.txn_count === 0 ? (
        <Text style={[type.small, styles.note]}>
          No transactions sync for this account, only its balance.
        </Text>
      ) : null}
    </Card>
  );
}

function Flow({ label, text, color }: { label: string; text: string; color: string }) {
  const { type } = useTheme();
  const styles = useStyles();
  return (
    <View style={styles.flowCell}>
      <Text style={type.small}>{label}</Text>
      <MaskedText
        style={[styles.flow, { color }]}
        numberOfLines={1}
        adjustsFontSizeToFit
        maxFontSizeMultiplier={maxDisplayFontScale}>
        {text}
      </MaskedText>
    </View>
  );
}

const useStyles = makeStyles(() => ({
  card: { marginHorizontal: layout.screenPad, marginTop: space(3), marginBottom: space(1) },
  sub: { marginTop: 2 },
  stats: { flexDirection: 'row', marginTop: space(3), gap: space(2) },
  balanceCell: { flex: 1.3 },
  flowCell: { flex: 1 },
  balance: { fontSize: 22, fontWeight: '700', fontVariant: ['tabular-nums'], marginTop: 2 },
  flow: { fontSize: 15, fontWeight: '600', fontVariant: ['tabular-nums'], marginTop: 6 },
  note: { marginTop: space(2) },
}));
