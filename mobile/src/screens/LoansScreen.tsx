/**
 * Loans: what is owed, when it ends, and the payoff plans the laptop worked
 * out. Read-only; terms are edited on the laptop.
 */
import { Text, View } from 'react-native';
import EmptyState from '../components/EmptyState';
import MaskedText from '../components/MaskedText';
import MoneyText from '../components/MoneyText';
import SectionHeader from '../components/SectionHeader';
import DocScreen from '../docs/DocScreen';
import type { LoansDoc } from '../docs/types';
import { monthYear } from '../format/dates';
import LoanList from '../planning/LoanList';
import { loansBasis, nextPayoff, rateLabel, totalOwed } from '../planning/math';
import { Note, PlanningSkeleton, StatCard } from '../planning/parts';
import PayoffPlanner from '../planning/PayoffPlanner';
import { formatCurrencyWhole, space, useTheme } from '../theme';

export default function LoansScreen() {
  return (
    <DocScreen title="Loans" doc="loans" skeleton={<PlanningSkeleton cards={[150, 260, 420]} />}>
      {(data) => <Loans doc={data} />}
    </DocScreen>
  );
}

function Loans({ doc }: { doc: LoansDoc }) {
  if (doc.loans.length === 0) {
    return (
      <>
        <EmptyState icon="🏦" title="No loans" message="Loans you link or add on the laptop show up here." />
        <Cards cards={doc.cards_at_minimum} />
      </>
    );
  }
  const planned = doc.summary.totals.loan_count > 0;
  return (
    <>
      <Hero doc={doc} />
      <LoanList loans={doc.loans} />
      {planned ? (
        <>
          <PayoffPlanner doc={doc} />
          <Note>{loansBasis(doc)}</Note>
        </>
      ) : null}
      <Cards cards={doc.cards_at_minimum} />
    </>
  );
}

function Hero({ doc }: { doc: LoansDoc }) {
  const { type } = useTheme();
  const { totals: t, excluded } = doc.summary;
  const planned = t.loan_count > 0;
  const next = nextPayoff(doc.summary.next_payoff);
  // The saved changes can leave a loan out on purpose. Older laptops don't say.
  const choice = doc.uses_saved_overrides === true;
  return (
    <View>
      <Text style={type.caption}>Total owed</Text>
      <MoneyText value={totalOwed(doc.loans)} size="hero" whole style={{ marginTop: space(1) }} />
      {planned ? (
        <Text style={[type.body, { marginTop: space(1), marginBottom: space(4) }]}>
          {t.debt_free_date
            ? `Debt-free ${monthYear(t.debt_free_date)} on the current plan`
            : 'Not paid off at the current payments'}
        </Text>
      ) : null}
      {planned ? (
        <StatCard
          lines={[
            { label: 'Average rate', value: rateLabel(t.weighted_rate), note: 'Weighted by balance' },
            {
              label: 'Monthly payment',
              value: formatCurrencyWhole(t.monthly_payment),
              note: [
                t.monthly_escrow > 0 && `Includes ${formatCurrencyWhole(t.monthly_escrow)} escrow`,
                t.payments_share_of_income != null
                  && `${Math.round(t.payments_share_of_income * 100)}% of recent take-home pay`,
              ].filter(Boolean).join(' · ') || undefined,
            },
            next && {
              label: 'Next to finish',
              value: monthYear(next.date),
              note: `${next.name}, freeing ${formatCurrencyWhole(next.frees)} a month`,
            },
          ]}
        />
      ) : null}
      {excluded.length > 0 ? (
        <MaskedText style={[type.small, { marginTop: space(2) }]}>
          {`${planned ? 'Rate, payment and dates leave out' : 'No payoff details for'} ${excluded.map((e) => e.name).join(', ')}: no rate or payment on the laptop${choice ? ', or you left it out there' : ''}.`}
        </MaskedText>
      ) : null}
    </View>
  );
}

function Cards({ cards }: { cards: LoansDoc['cards_at_minimum'] }) {
  if (cards.length === 0) return null;
  return (
    <>
      <SectionHeader label="Credit cards at the minimum" />
      <StatCard
        lines={cards.map((c) => ({
          label: c.name,
          value: formatCurrencyWhole(c.balance),
          note: [
            c.rate != null && rateLabel(c.rate),
            c.minimum_payment != null && `${formatCurrencyWhole(c.minimum_payment)}/mo`,
            c.never_pays_off
              ? 'never paid off at the minimum'
              : c.payoff_date && `pays off ${monthYear(c.payoff_date)}`,
            c.interest_remaining != null && `${formatCurrencyWhole(c.interest_remaining)} interest`,
          ].filter(Boolean).join(' · ') || undefined,
        }))}
      />
      <Note>If you paid only the minimum and added no new charges. Cards aren't part of the loan totals or plans.</Note>
    </>
  );
}
