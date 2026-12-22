/** Every loan, highest rate first, each with its share of what is owed. */
import { Pressable, StyleSheet, Text, View } from 'react-native';
import Card from '../components/Card';
import MaskedText from '../components/MaskedText';
import MoneyText from '../components/MoneyText';
import ProgressBar from '../components/ProgressBar';
import SectionHeader from '../components/SectionHeader';
import type { Loan } from '../docs/types';
import { monthYear } from '../format/dates';
import { useAppNavigation } from '../navigation/types';
import { useMask } from '../privacy';
import { formatCurrencyWhole, layout, makeStyles, space, useTheme } from '../theme';
import { isPaidOff, loanKind, monthlyPayment, rateLabel, share, sortLoans, totalOwed } from './math';

function ending(l: Loan): string {
  if (isPaidOff(l)) return 'Paid off';
  if (l.terms_missing) return 'Add its terms on the laptop to see payoff details';
  // With its terms known, no date means never.
  return l.payoff_date && !l.never_pays_off ? `Pays off ${monthYear(l.payoff_date)}` : 'Never paid off at this payment';
}

export default function LoanList({ loans }: { loans: Loan[] }) {
  const { type } = useTheme();
  const total = totalOwed(loans);
  return (
    <>
      <SectionHeader label="Loans" right={<Text style={type.small}>Highest rate first</Text>} />
      <Card padded={false}>
        {sortLoans(loans).map((l, i) => <Row key={l.id} loan={l} total={total} first={i === 0} />)}
      </Card>
      <Text style={[type.small, { marginTop: space(2) }]}>Bars show each loan's share of what you owe.</Text>
    </>
  );
}

function Row({ loan, total, first }: { loan: Loan; total: number; first: boolean }) {
  const { colors, type } = useTheme();
  const styles = useStyles();
  const { say } = useMask();
  const nav = useAppNavigation();
  const paid = isPaidOff(loan);
  const warn = !paid && (loan.terms_missing || loan.never_pays_off || !loan.payoff_date);
  const payment = paid ? null : monthlyPayment(loan);
  const facts = [loanKind(loan.kind), loan.rate != null && rateLabel(loan.rate)].filter(Boolean).join(' · ');
  const perMonth = payment != null ? `${formatCurrencyWhole(payment)}/mo` : null;
  return (
    <Pressable
      onPress={() => {
        if (nav.isFocused()) nav.push('Loan', { loanId: loan.id });
      }}
      accessibilityRole="button"
      accessibilityLabel={say(
        [
          loan.name, loanKind(loan.kind), `${formatCurrencyWhole(loan.balance)} owed`,
          loan.rate != null && `${rateLabel(loan.rate)} interest`,
          payment != null && `${formatCurrencyWhole(payment)} a month`, ending(loan),
        ].filter(Boolean).join(', '),
      )}
      style={({ pressed }) => [styles.row, !first && styles.divider, pressed && styles.pressed]}>
      <View style={styles.main}>
        <View style={styles.line}>
          <Text style={[type.body, styles.name]} numberOfLines={2}>{loan.name}</Text>
          <MoneyText value={loan.balance} size="title" whole />
        </View>
        <View style={styles.line}>
          <MaskedText style={[type.small, styles.name]}>{facts}</MaskedText>
          {perMonth ? <MaskedText style={[type.small, styles.figure]}>{perMonth}</MaskedText> : null}
        </View>
        {paid ? null : (
          <ProgressBar
            progress={share(loan.balance, total)}
            color={loan.terms_missing ? colors.textFaint : colors.accent}
            style={{ marginVertical: space(1.5) }}
          />
        )}
        <Text style={[type.small, warn && { color: colors.warning }]}>{ending(loan)}</Text>
      </View>
      <Text style={styles.chevron} maxFontSizeMultiplier={1.3}>›</Text>
    </Pressable>
  );
}

const useStyles = makeStyles(({ colors }) => ({
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space(3),
    paddingHorizontal: layout.cardPad,
    paddingVertical: space(3.5),
  },
  divider: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border },
  pressed: { opacity: 0.6 },
  main: { flex: 1, minWidth: 0 },
  line: { flexDirection: 'row', alignItems: 'baseline', gap: space(3) },
  name: { flex: 1, minWidth: 0 },
  figure: { fontVariant: ['tabular-nums'], textAlign: 'right' },
  chevron: { fontSize: 20, color: colors.textFaint },
}));
