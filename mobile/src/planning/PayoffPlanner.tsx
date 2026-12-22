/**
 * The laptop's three payoff plans side by side, and the same plans with a
 * fixed extra payment. Neutral on purpose: it says what each costs and when
 * it ends, and recommends none.
 */
import { useState } from 'react';
import { Text, View } from 'react-native';
import Card from '../components/Card';
import Chip from '../components/Chip';
import MaskedText from '../components/MaskedText';
import MoneyText from '../components/MoneyText';
import SectionHeader from '../components/SectionHeader';
import type { LoansDoc, PayoffPlan } from '../docs/types';
import { monthYear } from '../format/dates';
import { useMask } from '../privacy';
import { formatCurrencyWhole, makeStyles, maxDisplayFontScale, space, useTheme } from '../theme';
import Segmented from '../wealth/Segmented';
import BalanceCurve from './BalanceCurve';
import {
  deltaSentence, duration, extrasFor, finishes, pickCurve, pickPlan, PLAN_NAMES, planDelta, type PlanKey, PLANS, rateLabel,
} from './math';

const HOW: Record<PlanKey, string> = {
  current: 'Scheduled payments only. When a loan ends, its payment stops.',
  avalanche: 'Each finished loan’s payment moves to the highest rate left.',
  snowball: 'Each finished loan’s payment moves to the smallest balance left.',
};

const HOW_EXTRA = 'Scheduled payments plus the extra. When a loan ends, its payment stops.';

export default function PayoffPlanner({ doc }: { doc: LoansDoc }) {
  const { type } = useTheme();
  const styles = useStyles();
  const { say } = useMask();
  const [key, setKey] = useState<PlanKey>('current');
  const [wantedExtra, setExtra] = useState(0);
  const isCurrent = key === 'current';
  const extras = extrasFor(doc, key);
  const extra = extras.includes(wantedExtra) ? wantedExtra : 0;
  const plan = pickPlan(doc, key, extra);
  const { current } = doc.plans;
  const shown = pickCurve(doc, key, extra);
  const difference = isCurrent && extra === 0
    ? null
    : deltaSentence(planDelta(current, plan), formatCurrencyWhole, isCurrent ? 'paying nothing extra' : undefined);

  return (
    <>
      <SectionHeader label="Payoff planner" />
      <Card>
        <Segmented options={PLANS} value={key} onChange={setKey} />
        <Text style={[type.small, styles.gap]}>{isCurrent && extra > 0 ? HOW_EXTRA : HOW[key]}</Text>

        <View style={styles.figures}>
          <View
            style={styles.figure}
            accessible
            accessibilityLabel={plan.debt_free_date
              ? `Debt-free ${monthYear(plan.debt_free_date)}, in ${duration(plan.months ?? 0)}`
              : 'Debt-free date: never at these payments'}>
            <Text style={type.small}>Debt-free</Text>
            <Text style={styles.big} maxFontSizeMultiplier={maxDisplayFontScale}>
              {plan.debt_free_date ? monthYear(plan.debt_free_date) : 'Never'}
            </Text>
            {plan.months != null ? <Text style={type.small}>{`in ${duration(plan.months)}`}</Text> : null}
          </View>
          <View
            style={styles.figure}
            accessible
            accessibilityLabel={say(`Interest still to pay: ${plan.total_interest == null
              ? 'unknown' : formatCurrencyWhole(plan.total_interest)}`)}>
            <Text style={type.small}>Interest still to pay</Text>
            <MoneyText value={plan.total_interest} whole style={styles.big} />
          </View>
        </View>
        {difference ? (
          <MaskedText style={[type.body, styles.gap]}>{difference}</MaskedText>
        ) : null}

        {doc.extra_payments.length > 0 ? (
          <View style={styles.block}>
            <Text style={type.caption}>Extra payment each month</Text>
            {extras.length === 0 ? (
              <Text style={[type.small, { marginTop: space(2) }]}>
                Extra money needs an order to go in. Choose Avalanche or Snowball to see what it does.
              </Text>
            ) : (
              <View style={styles.chips}>
                {/* The same fixed choices for everyone, so not masked. */}
                {[0, ...extras].map((n) => (
                  <Chip
                    key={n}
                    label={n === 0 ? 'None' : `+$${n}`}
                    selected={n === extra}
                    onPress={() => setExtra(n)}
                    style={{ paddingVertical: space(2.5) }}
                  />
                ))}
              </View>
            )}
          </View>
        ) : null}

        <PayoffOrder plan={plan} />
        {isCurrent && extra === 0 ? null : <ExtraGoes plan={plan} extra={extra} freed={!isCurrent} />}

        {current.curve.length > 1 ? (
          <View style={styles.block}>
            <BalanceCurve
              name="Current"
              curve={current.curve}
              alternative={shown.curve ? { name: shown.name, curve: shown.curve } : undefined}
            />
            {!shown.exact ? (
              <Text style={[type.small, styles.gap]}>
                {`The ${isCurrent ? '' : 'dashed '}line is ${shown.name} without the extra payment. The laptop didn't send a balance over time for this one.`}
              </Text>
            ) : null}
          </View>
        ) : null}
      </Card>
    </>
  );
}

function PayoffOrder({ plan }: { plan: PayoffPlan }) {
  const { type } = useTheme();
  const styles = useStyles();
  if (plan.payoff_order.length === 0) return null;
  return (
    <View style={styles.block}>
      <Text style={type.caption}>Payoff order</Text>
      {plan.payoff_order.map((p, i) => {
        const when = finishes(p) ? monthYear(p.date) : 'Never';
        return (
          <View key={p.id} style={styles.step} accessible accessibilityLabel={`${i + 1}. ${p.name}, ${when}`}>
            <Text style={[type.body, styles.number]}>{i + 1}</Text>
            <Text style={[type.body, styles.name]} numberOfLines={2}>{p.name}</Text>
            <Text style={[type.small, styles.when]}>{when}</Text>
          </View>
        );
      })}
    </View>
  );
}

function ExtraGoes({ plan, extra, freed }: { plan: PayoffPlan; extra: number; freed: boolean }) {
  const { type } = useTheme();
  const styles = useStyles();
  if (plan.extra_goes_to.length === 0) return null;
  return (
    <View style={styles.block}>
      <Text style={type.caption}>{`Where ${[extra > 0 && 'extra', freed && 'freed-up'].filter(Boolean).join(' and ')} money goes`}</Text>
      {plan.extra_goes_to.map((p, i) => {
        const [from, to] = [monthYear(p.from_date), monthYear(p.to_date)];
        // No end date: that loan is never paid off.
        const when = !to ? `From ${from}` : from === to ? from : `${from} – ${to}`;
        return (
          <View key={`${i}-${p.from_date}`} style={styles.step}>
            <MaskedText style={[type.body, styles.name]}>{`${p.name} at ${rateLabel(p.rate)}`}</MaskedText>
            <Text style={[type.small, styles.when]}>{when}</Text>
          </View>
        );
      })}
    </View>
  );
}

const useStyles = makeStyles(({ colors, type }) => ({
  gap: { marginTop: space(3) },
  figures: { flexDirection: 'row', gap: space(4), marginTop: space(4) },
  figure: { flex: 1, minWidth: 0 },
  big: { ...type.h1, fontVariant: ['tabular-nums'], marginTop: 2 },
  block: { marginTop: space(6) },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: space(2), marginTop: space(2.5) },
  step: { flexDirection: 'row', alignItems: 'baseline', gap: space(3), marginTop: space(2.5) },
  number: { minWidth: 18, fontWeight: '700', color: colors.accent, fontVariant: ['tabular-nums'] },
  name: { flex: 1, minWidth: 0 },
  when: { flexShrink: 1, maxWidth: '50%', textAlign: 'right', fontVariant: ['tabular-nums'] },
}));
