/** One loan: its terms, what is left to pay, and where it falls in each plan. */
import { Pressable, Text, View } from 'react-native';
import Card from '../components/Card';
import EmptyState from '../components/EmptyState';
import MaskedText from '../components/MaskedText';
import MoneyText from '../components/MoneyText';
import SectionHeader from '../components/SectionHeader';
import DocScreen from '../docs/DocScreen';
import { useDoc } from '../docs/store';
import type { Loan, LoansDoc } from '../docs/types';
import { monthYear } from '../format/dates';
import { useAppNavigation, useAppRoute } from '../navigation/types';
import BalanceCurve from '../planning/BalanceCurve';
import {
  duration, isPaidOff, loanKind, monthlyPayment, payoffPosition, PLANS, rateLabel, remainingSplit,
} from '../planning/math';
import { Note, PlanningSkeleton, StatCard } from '../planning/parts';
import { useMask } from '../privacy';
import { formatCurrency, formatCurrencyWhole, layout, makeStyles, space, useTheme } from '../theme';

export default function LoanScreen() {
  const { loanId } = useAppRoute<'Loan'>().params;
  const { data } = useDoc('loans');
  const title = data?.loans.find((l) => l.id === loanId)?.name ?? 'Loan';
  return (
    <DocScreen title={title} doc="loans" skeleton={<PlanningSkeleton cards={[280, 230]} />}>
      {(doc) => {
        const loan = doc.loans.find((l) => l.id === loanId);
        return loan ? (
          <Detail loan={loan} doc={doc} />
        ) : (
          <EmptyState icon="🏦" title="Loan not found" message="It isn't in the latest data from your laptop." />
        );
      }}
    </DocScreen>
  );
}

function Detail({ loan, doc }: { loan: Loan; doc: LoansDoc }) {
  const { colors, type } = useTheme();
  const paid = isPaidOff(loan);
  const total = monthlyPayment(loan);
  const escrow = loan.escrow_monthly ?? 0;
  const status = paid
    ? 'Paid off'
    : loan.payoff_date
      ? `Pays off ${monthYear(loan.payoff_date)}`
      : loan.terms_missing
        ? null
        : 'At the payment on file, this loan is never paid off';
  const never = !paid && !loan.payoff_date && !loan.terms_missing;
  return (
    <>
      {/* In full here: the header has room for one short line. */}
      <Text style={type.h2}>{loan.name}</Text>
      <Text style={type.small}>{loanKind(loan.kind)}</Text>
      <MoneyText value={loan.balance} size="hero" whole style={{ marginTop: space(3) }} />
      {status ? (
        <Text style={[type.body, { marginTop: space(1) }, never && { color: colors.warning }]}>
          {status}
        </Text>
      ) : null}
      {loan.terms_missing && !paid ? (
        <Card style={{ marginTop: space(4) }}>
          <Text style={type.h2}>Terms needed</Text>
          <Text style={[type.small, { marginTop: space(1) }]}>
            The laptop has no complete rate and payment for this loan. Add them there to see its payoff date and interest.
          </Text>
        </Card>
      ) : null}

      <View style={{ marginTop: space(4) }}>
        <StatCard
          lines={[
            loan.rate != null ? { label: 'Interest rate', value: rateLabel(loan.rate) } : null,
            !paid && total != null
              ? {
                  label: 'Monthly payment',
                  value: formatCurrency(total),
                  note: escrow > 0
                    ? `${formatCurrency(loan.payment)} principal and interest, ${formatCurrency(escrow)} escrow`
                    : undefined,
                }
              : null,
            !paid && loan.months_remaining != null
              ? { label: 'Time left', value: duration(loan.months_remaining) }
              : null,
            !paid && loan.interest_remaining != null
              ? { label: 'Interest still to pay', value: formatCurrencyWhole(loan.interest_remaining) }
              : null,
            loan.ytd_principal_paid != null
              ? { label: 'Principal paid this year', value: formatCurrencyWhole(loan.ytd_principal_paid) }
              : null,
            loan.ytd_interest_paid != null
              ? { label: 'Interest paid this year', value: formatCurrencyWhole(loan.ytd_interest_paid) }
              : null,
            loan.origination_date ? { label: 'Started', value: monthYear(loan.origination_date) } : null,
            loan.maturity_date ? { label: 'Final due date', value: monthYear(loan.maturity_date) } : null,
          ]}
        />
      </View>

      <Split loan={loan} />

      {!paid && loan.curve.length > 1 ? (
        <>
          <SectionHeader label="Balance over time" />
          <Card>
            <BalanceCurve name="Scheduled payments" curve={loan.curve} />
          </Card>
        </>
      ) : null}

      {loan.pieces.length > 0 ? (
        <>
          <SectionHeader label="Made up of" />
          <Card padded={false}>
            <Pieces pieces={loan.pieces} />
          </Card>
        </>
      ) : null}

      <Places loan={loan} doc={doc} />
      {loan.account_id != null ? <TransactionsLink accountId={loan.account_id} title={loan.name} /> : null}
      <Note>Read-only. Change this loan's terms on the laptop.</Note>
    </>
  );
}

function Split({ loan }: { loan: Loan }) {
  const { colors, type } = useTheme();
  const styles = useStyles();
  const { say } = useMask();
  const split = remainingSplit(loan);
  if (!split) return null;
  const sides = [
    { label: 'Principal', value: split.principal, color: colors.accent, grow: 1 - split.interestShare },
    { label: 'Interest', value: split.interest, color: colors.expense, grow: split.interestShare },
  ];
  return (
    <>
      <SectionHeader label="Left to pay" />
      <Card>
        <View
          accessible
          accessibilityLabel={say(
            `Left to pay: ${formatCurrencyWhole(split.principal)} principal and ${formatCurrencyWhole(split.interest)} interest`,
          )}>
          <View style={styles.sides}>
            {sides.map((s, i) => (
              <View key={s.label} style={[styles.side, i === 1 && styles.right]}>
                <View style={styles.key}>
                  <View style={[styles.dot, { backgroundColor: s.color }]} />
                  <Text style={type.small}>{s.label}</Text>
                </View>
                <MoneyText value={s.value} size="title" whole />
              </View>
            ))}
          </View>
          <View style={styles.bar}>
            {sides.map((s) => (s.grow > 0 ? (
              <View key={s.label} style={[styles.part, { flexGrow: s.grow, backgroundColor: s.color }]} />
            ) : null))}
          </View>
          <MaskedText style={[type.small, { marginTop: space(2.5) }]}>
            {`${formatCurrencyWhole(split.principal + split.interest)} in all, at the scheduled payments`}
          </MaskedText>
        </View>
      </Card>
    </>
  );
}

function Pieces({ pieces }: { pieces: Loan['pieces'] }) {
  const { type } = useTheme();
  const styles = useStyles();
  const { say } = useMask();
  return pieces.map((p, i) => {
    const name = p.label || `Part ${i + 1}`;
    const facts = [
      p.rate != null && rateLabel(p.rate),
      p.payment != null && `${formatCurrency(p.payment)}/mo`,
    ].filter(Boolean).join(' · ');
    return (
      <View
        key={i}
        accessible
        accessibilityLabel={say(`${name}, ${formatCurrency(p.balance)}${facts ? `, ${facts}` : ''}`)}
        style={[styles.piece, i > 0 && styles.divider]}>
        <View style={styles.name}>
          <Text style={type.body} numberOfLines={2}>{name}</Text>
          {facts ? <MaskedText style={type.small}>{facts}</MaskedText> : null}
        </View>
        <MoneyText value={p.balance} />
      </View>
    );
  });
}

function Places({ loan, doc }: { loan: Loan; doc: LoansDoc }) {
  const lines = PLANS.map(({ key, label }) => {
    const p = payoffPosition(doc.plans[key], loan.id);
    // First of one says nothing.
    return p && p.of > 1
      ? { label, value: p.date ? monthYear(p.date) : 'Never', note: `Finishes ${p.place} of ${p.of}` }
      : null;
  });
  if (lines.every((l) => l === null)) return null;
  return (
    <>
      <SectionHeader label="In each payoff plan" />
      <StatCard lines={lines} />
    </>
  );
}

function TransactionsLink({ accountId, title }: { accountId: number; title: string }) {
  const { type } = useTheme();
  const styles = useStyles();
  const nav = useAppNavigation();
  return (
    <Pressable
      onPress={() => {
        if (nav.isFocused()) nav.push('Transactions', { accountId, title });
      }}
      accessibilityRole="button"
      style={({ pressed }) => [{ marginTop: space(6) }, pressed && { opacity: 0.6 }]}>
      <Card padded={false}>
        <View style={styles.piece}>
          <Text style={[type.body, styles.name]}>View transactions</Text>
          <Text style={styles.chevron} maxFontSizeMultiplier={1.3}>›</Text>
        </View>
      </Card>
    </Pressable>
  );
}

const useStyles = makeStyles(({ colors }) => ({
  sides: { flexDirection: 'row', justifyContent: 'space-between', gap: space(3) },
  side: { flexShrink: 1, minWidth: 0, gap: 2 },
  right: { alignItems: 'flex-end' },
  key: { flexDirection: 'row', alignItems: 'center', gap: space(1.5) },
  dot: { width: 8, height: 8, borderRadius: 4 },
  bar: { flexDirection: 'row', height: 12, gap: 2, marginTop: space(3) },
  part: { flexBasis: 0, minWidth: 4, borderRadius: 3 },
  piece: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space(3),
    minHeight: layout.minTouch,
    paddingHorizontal: layout.cardPad,
    paddingVertical: space(3),
  },
  divider: { borderTopWidth: 1, borderTopColor: colors.borderSubtle },
  name: { flex: 1, minWidth: 0 },
  chevron: { fontSize: 20, color: colors.textFaint },
}));
