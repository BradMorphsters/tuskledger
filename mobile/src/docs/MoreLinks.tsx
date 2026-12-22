/**
 * The "More" rows at the foot of Spending and Wealth: the way in to the
 * laptop-computed screens. A row shows only once its document has arrived,
 * so with an older laptop the whole section stays away.
 */
import { Pressable, StyleSheet, Text, View } from 'react-native';
import Card from '../components/Card';
import MaskedText from '../components/MaskedText';
import SectionHeader from '../components/SectionHeader';
import { useAppNavigation } from '../navigation/types';
import { useMask } from '../privacy';
import { localToday } from '../spending/months';
import { formatCurrencyWhole, formatDate, layout, makeStyles, space, useTheme } from '../theme';
import { useDocsStore } from './store';
import * as line from './summaries';

type Route =
  | 'Recurring' | 'CashFlow' | 'Paychecks'
  | 'Loans' | 'Goals' | 'Retirement' | 'Performance' | 'TaxWatch' | 'Research';

interface Link {
  route: Route;
  glyph: string;
  label: string;
  /** Null until the document is there. May hold money, so mask it. */
  summary: string | null;
}

const fmt: line.Formatters = { money: formatCurrencyWhole, day: formatDate };

export function SpendingMore() {
  const today = localToday();
  const { recurring, cashflow, paychecks } = useDocsStore((s) => s.docs);
  return (
    <More
      links={[
        { route: 'Recurring', glyph: '🔁', label: 'Recurring', summary: recurring ? line.recurringLine(recurring.data, fmt, today) : null },
        { route: 'CashFlow', glyph: '🌊', label: 'Cash flow', summary: cashflow ? line.cashFlowLine(cashflow.data, fmt, today) : null },
        { route: 'Paychecks', glyph: '💵', label: 'Paychecks', summary: paychecks ? line.paychecksLine(paychecks.data, fmt, today) : null },
      ]}
    />
  );
}

export function WealthMore() {
  const today = localToday();
  const { loans, goals, retirement, investments, research } = useDocsStore((s) => s.docs);
  return (
    <More
      links={[
        { route: 'Loans', glyph: '🏦', label: 'Loans', summary: loans ? line.loansLine(loans.data, fmt) : null },
        { route: 'Goals', glyph: '🎯', label: 'Goals', summary: goals ? line.goalsLine(goals.data) : null },
        { route: 'Retirement', glyph: '🌅', label: 'Retirement', summary: retirement ? line.retirementLine(retirement.data, fmt) : null },
        { route: 'Performance', glyph: '📈', label: 'Performance', summary: investments ? line.performanceLine(investments.data, fmt) : null },
        { route: 'TaxWatch', glyph: '🧾', label: 'Tax watch', summary: investments ? line.taxLine(investments.data, fmt, today) : null },
        { route: 'Research', glyph: '🔬', label: 'Research', summary: research ? line.researchLine(research.data) : null },
      ]}
    />
  );
}

function More({ links }: { links: Link[] }) {
  const { type } = useTheme();
  const styles = useStyles();
  const { say } = useMask();
  const navigation = useAppNavigation();
  const shown = links.filter((l) => l.summary !== null);
  if (shown.length === 0) return null;
  // isFocused: a second tap during the slide would push the screen twice.
  const open = (route: Route) => {
    if (navigation.isFocused()) navigation.push(route);
  };
  return (
    <>
      <SectionHeader label="More" />
      <Card padded={false}>
        {shown.map((l, i) => (
          <Pressable
            key={l.route}
            onPress={() => open(l.route)}
            accessibilityRole="button"
            accessibilityLabel={`${l.label}. ${say(l.summary ?? '')}`}
            style={({ pressed }) => [styles.row, i > 0 && styles.divider, pressed && styles.pressed]}>
            <View style={styles.circle}>
              <Text style={styles.glyph}>{l.glyph}</Text>
            </View>
            <View style={styles.text}>
              <Text style={type.body} numberOfLines={1}>
                {l.label}
              </Text>
              <MaskedText style={type.small} numberOfLines={1}>
                {l.summary}
              </MaskedText>
            </View>
            <Text style={styles.chevron}>›</Text>
          </Pressable>
        ))}
      </Card>
    </>
  );
}

const useStyles = makeStyles(({ colors }) => ({
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space(3),
    minHeight: layout.minTouch,
    paddingHorizontal: layout.cardPad,
    paddingVertical: space(3),
  },
  divider: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border },
  pressed: { opacity: 0.6 },
  circle: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.surfaceElevated,
  },
  glyph: { fontSize: 17 },
  text: { flex: 1, minWidth: 0 },
  chevron: { fontSize: 20, color: colors.textFaint },
}));
