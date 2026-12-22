/**
 * Budgets at a glance: what is left overall, with a tick on the bar for
 * how much of the month has gone, then the categories nearest their limit.
 * Hidden when this month has no budget.
 */
import { memo } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import MaskedText from '../components/MaskedText';
import MoneyText from '../components/MoneyText';
import ProgressBar from '../components/ProgressBar';
import SectionHeader from '../components/SectionHeader';
import type { BudgetProgress, BudgetProgressRow } from '../db/queries';
import { useMask } from '../privacy';
import { formatCurrencyWhole, makeStyles, type Palette, space, useTheme } from '../theme';
import { budgetTone } from '../spending/breakdown';
import { monthElapsed } from './attention';
import { SectionAction, TapCard } from './parts';

const AT_RISK = 3;

const barColor = (spent: number, limit: number, c: Palette) =>
  ({ ok: c.income, warning: c.warning, expense: c.expense })[budgetTone(spent, limit)];

/** All spending against the whole budget, or against its categories added up
 *  when it has no total. The Spending tab and Ask Tusk count it this way too. */
function overall(b: BudgetProgress): { spent: number; limit: number } | null {
  const limit = b.total_limit || b.rows.reduce((s, r) => s + r.limit_amount, 0);
  return limit > 0 ? { spent: b.total_spent, limit } : null;
}

function BudgetsCard({ budget, now, onOpen }: { budget: BudgetProgress | null; now: Date; onOpen: () => void }) {
  const { colors, type } = useTheme();
  const styles = useStyles();
  const { say } = useMask();
  const total = budget ? overall(budget) : null;
  if (!budget || !total) return null;

  const spent = Math.max(0, total.spent);
  const left = total.limit - spent;
  const used = spent / total.limit;
  const gone = monthElapsed(now);
  const over = budgetTone(spent, total.limit) === 'expense';
  // Already sorted by share used.
  const risky = budget.rows.filter((r) => r.pct > 0).slice(0, AT_RISK);
  const whole = formatCurrencyWhole;
  const summary = [
    `Budget: ${say(whole(Math.abs(left)))} ${over ? 'over' : 'left'} of ${say(whole(total.limit))}`,
    ...risky.map((r) => `${r.category} ${say(`${whole(r.spent)} of ${whole(r.limit_amount)}`)}`),
  ].join('. ');

  return (
    <>
      <SectionHeader
        label="Budgets"
        right={<SectionAction label="Spending" spoken="Open Spending" onPress={onOpen} />}
      />
      <TapCard summary={summary} hint="Opens Spending" onPress={onOpen}>
        <Text style={type.caption}>{over ? 'Over budget by' : 'Left this month'}</Text>
        <MoneyText
          value={Math.abs(left)}
          size="display"
          tone={over ? 'expense' : 'neutral'}
          whole
          style={{ marginTop: space(1) }}
        />
        <View style={styles.bar}>
          <ProgressBar progress={used} color={barColor(spent, total.limit, colors)} height={8} />
          <View style={[styles.tick, { left: `${gone * 100}%` }]} />
        </View>
        <MaskedText style={[type.small, styles.note]}>
          {whole(spent)} of {whole(total.limit)} spent · day {now.getDate()} of{' '}
          {new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate()}
        </MaskedText>
        {risky.length > 0 && (
          <>
            <View style={styles.divider} />
            <Text style={type.caption}>Closest to the limit</Text>
            {risky.map((r) => (
              <Category key={r.category} row={r} />
            ))}
          </>
        )}
      </TapCard>
    </>
  );
}

export default memo(BudgetsCard);

function Category({ row }: { row: BudgetProgressRow }) {
  const { colors, type } = useTheme();
  const styles = useStyles();
  const color = barColor(row.spent, row.limit_amount, colors);
  const over = budgetTone(row.spent, row.limit_amount) === 'expense';
  return (
    <View style={styles.category}>
      <View style={styles.categoryHeader}>
        <Text style={[type.body, styles.categoryName]} numberOfLines={1}>
          {row.category}
        </Text>
        <MaskedText style={[type.small, styles.tabular, over && { color }]}>
          {formatCurrencyWhole(row.spent)} of {formatCurrencyWhole(row.limit_amount)}
        </MaskedText>
      </View>
      <ProgressBar progress={row.pct} color={color} height={4} style={{ marginTop: space(1.5) }} />
    </View>
  );
}

const useStyles = makeStyles(({ colors }) => ({
  bar: { marginTop: space(3), justifyContent: 'center' },
  tick: {
    position: 'absolute',
    width: 2,
    height: 16,
    marginLeft: -1,
    borderRadius: 1,
    backgroundColor: colors.textMuted,
  },
  note: { marginTop: space(3) },
  divider: {
    height: StyleSheet.hairlineWidth,
    backgroundColor: colors.border,
    marginVertical: space(4),
  },
  category: { marginTop: space(3) },
  categoryHeader: { flexDirection: 'row', alignItems: 'baseline', gap: space(3) },
  categoryName: { flex: 1, minWidth: 0 },
  tabular: { fontVariant: ['tabular-nums'] },
}));
