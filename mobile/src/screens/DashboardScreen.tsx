/**
 * UNUSED. Replaced by HomeScreen and the sections in src/home/; nothing
 * imports this file and it can be deleted.
 *
 * Dashboard — the open-the-app-and-glance screen.
 *
 * Hierarchy (top → bottom): net-worth hero with a 30-day delta chip
 * and a full-bleed chart you can scrub; the grouped Accounts card; this month's
 * income vs spending; the weekly digest; spending pace; upcoming bills;
 * budgets; safe-to-spend with the "can I afford this?" field
 * (laptop-computed, cached — see insights/store; kept low on purpose);
 * top spend categories; recent activity. All reads come from
 * the local SQLite mirror — instant, even offline — and the SyncBadge
 * in the header says how fresh that mirror is.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import Animated, { FadeInDown } from 'react-native-reanimated';
import { LineChart, type ScrubPoint } from '../charts';
import Card from '../components/Card';
import Chip from '../components/Chip';
import { SettingsButton } from '../components/HeaderButton';
import MaskedText from '../components/MaskedText';
import MoneyText from '../components/MoneyText';
import ProgressBar from '../components/ProgressBar';
import SectionHeader from '../components/SectionHeader';
import Screen from '../components/Screen';
import SkeletonBlock from '../components/SkeletonBlock';
import PaceChart from '../components/PaceChart';
import SafeToSpendCard from '../components/SafeToSpendCard';
import TransactionRow from '../components/TransactionRow';
import WeeklyDigestCard from '../components/WeeklyDigestCard';
import { categoryGlyph } from '../components/categoryGlyph';
import {
  BudgetProgress,
  CategoryTotal,
  MonthSummary,
  NetWorthPoint,
  NetWorthSnapshot,
  SpendingPace,
  TransactionRow as Tx,
  UpcomingBillRow,
  budgetProgress,
  currentMonthSummary,
  listTransactions,
  netWorth,
  netWorthHistory,
  spendingPace,
  topCategoriesThisMonth,
  upcomingBills,
} from '../db/queries';
import { useInsightsStore } from '../insights/store';
import { localToday } from '../spending/months';
import { useAppNavigation } from '../navigation/types';
import { useMask } from '../privacy';
import { useSyncStore } from '../sync/manager';
import {
  formatCurrency,
  formatCurrencyWhole,
  formatDate,
  formatDelta,
  layout,
  makeStyles,
  type Palette,
  space,
  useTheme,
} from '../theme';
import AccountsBreakdown from './AccountsBreakdown';

const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
                     'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** Chart window options — label ↔ days of snapshot history. */
const RANGES: { key: number; label: string }[] = [
  { key: 30, label: '1M' },
  { key: 90, label: '3M' },
  { key: 365, label: '1Y' },
];

/**
 * Delta vs ~30 days ago, from the snapshot history. Picks the snapshot
 * closest to the 30-day mark; returns null when history doesn't reach
 * back far enough (≥ 20 days) to make the comparison honest.
 */
function delta30d(history: NetWorthPoint[], current: number): number | null {
  if (history.length < 2) return null;
  const target = Date.now() - 30 * 86400000;
  let best: NetWorthPoint | null = null;
  let bestDist = Infinity;
  for (const p of history) {
    const dist = Math.abs(new Date(p.date + 'T12:00:00').getTime() - target);
    if (dist < bestDist) {
      best = p;
      bestDist = dist;
    }
  }
  if (!best) return null;
  const ageDays = (Date.now() - new Date(best.date + 'T12:00:00').getTime()) / 86400000;
  if (ageDays < 20) return null; // history too short for a "30d" claim
  return current - best.net_worth;
}

export default function DashboardScreen() {
  const { colors, type } = useTheme();
  const styles = useStyles();
  const navigation = useAppNavigation();
  const dataVersion = useSyncStore((s) => s.dataVersion);
  const insights = useInsightsStore((s) => s.insights);
  const [summary, setSummary] = useState<MonthSummary | null>(null);
  const [topCats, setTopCats] = useState<CategoryTotal[]>([]);
  const [budget, setBudget] = useState<BudgetProgress | null>(null);
  const [pace, setPace] = useState<SpendingPace | null>(null);
  const [nw, setNw] = useState<NetWorthSnapshot | null>(null);
  const [range, setRange] = useState(90);
  const [history, setHistory] = useState<NetWorthPoint[]>([]);
  // Fixed 90d window for the 30-day delta chip, independent of the
  // chart range the user picked (1M history can't answer "30d ago"
  // reliably; 1Y just wastes rows on it).
  const [deltaHistory, setDeltaHistory] = useState<NetWorthPoint[]>([]);
  const [recent, setRecent] = useState<Tx[]>([]);
  const [bills, setBills] = useState<UpcomingBillRow[]>([]);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const [s, c, b, p, n, h, r, ub] = await Promise.all([
        currentMonthSummary(),
        topCategoriesThisMonth(5),
        budgetProgress(),
        spendingPace(),
        netWorth(),
        netWorthHistory(90),
        listTransactions({ limit: 6 }),
        upcomingBills(4),
      ]);
      if (cancelled) return;
      setSummary(s);
      setTopCats(c);
      setBudget(b);
      setPace(p);
      setNw(n);
      setDeltaHistory(h);
      setRecent(r);
      setBills(ub);
      setLoaded(true);
    })();
    return () => {
      cancelled = true;
    };
  }, [dataVersion]);

  // Chart window re-queries on range change without reloading the
  // whole dashboard.
  useEffect(() => {
    let cancelled = false;
    netWorthHistory(range).then((h) => {
      if (!cancelled) setHistory(h);
    });
    return () => {
      cancelled = true;
    };
  }, [dataVersion, range]);

  const drillIntoCategory = (category: string) =>
    navigation.push('Transactions', { category, title: category });

  const delta = nw ? delta30d(deltaHistory, nw.net) : null;
  const maxFlow = Math.max(summary?.income ?? 0, summary?.spending ?? 0, 1);
  const maxCat = Math.max(...topCats.map((c) => c.total), 1);

  return (
    <Screen kicker="Tusk Ledger" title="Overview" actions={<SettingsButton />}>
      {/* ── Net worth hero ──────────────────────────────────────── */}
      {!loaded ? (
        <View style={styles.hero}>
          <SkeletonBlock width={110} height={12} />
          <SkeletonBlock width={240} height={40} style={{ marginTop: space(2) }} />
          <SkeletonBlock height={64} style={{ marginTop: space(4) }} />
        </View>
      ) : (
        <NetWorthHero
          net={nw?.net}
          delta={delta}
          history={history}
          range={range}
          onRange={setRange}
        />
      )}

      {/* ── Accounts ────────────────────────────────────────────── */}
      <AccountsBreakdown />

      {/* ── This month ──────────────────────────────────────────── */}
      <SectionHeader
        label="This month"
        right={
          loaded ? (
            <Text style={type.small}>
              {summary?.transactionCount ?? 0} transactions
            </Text>
          ) : undefined
        }
      />
      {!loaded ? (
        <Card>
          <SkeletonBlock height={16} />
          <SkeletonBlock height={16} style={{ marginTop: space(3) }} />
          <SkeletonBlock height={24} width={140} style={{ marginTop: space(3) }} />
        </Card>
      ) : (
      <Card>
        <FlowRow
          label="Income"
          amount={summary?.income ?? 0}
          max={maxFlow}
          color={colors.income}
        />
        <FlowRow
          label="Spending"
          amount={summary?.spending ?? 0}
          max={maxFlow}
          color={colors.expense}
          negative
        />
        <View style={styles.divider} />
        <View style={styles.netRow}>
          <Text style={[type.body, { fontWeight: '600' }]}>Net</Text>
          <MoneyText value={summary?.net ?? 0} size="title" tone="auto" signed />
        </View>
        <Text style={[type.small, { marginTop: space(2) }]}>
          Transfers excluded
        </Text>
      </Card>
      )}

      {/* ── Weekly digest (laptop-computed; hidden until first insights sync) ── */}
      {insights?.weekly_digest && <WeeklyDigestCard digest={insights.weekly_digest} today={localToday()} />}

      {/* ── Spending pace (hidden when <2 baseline months of data) ─── */}
      {pace && <PaceCard pace={pace} />}

      {/* ── Upcoming bills (mortgage + CC due dates; hidden when none) ── */}
      {bills.length > 0 && (
        <>
          <SectionHeader label="Upcoming bills" />
          <Card>
            {bills.map((b, i) => (
              <BillLine key={b.id} bill={b} first={i === 0} />
            ))}
          </Card>
        </>
      )}

      {/* ── Budgets (only when a budget exists for this month) ──── */}
      {budget && budget.rows.length > 0 && (
        <>
          <SectionHeader
            label="Budgets"
            right={
              budget.total_limit != null ? (
                <MaskedText style={type.small}>
                  {formatCurrency(budget.total_spent)} of {formatCurrency(budget.total_limit)}
                </MaskedText>
              ) : undefined
            }
          />
          <Card>
            {budget.rows.map((b, i) => (
              <BudgetLine key={b.category} row={b} first={i === 0} />
            ))}
          </Card>
        </>
      )}

      {/* ── Safe to spend (laptop-computed; hidden until first insights sync).
          Deliberately low on the page: it's a paycheck-to-paycheck number and
          not everyone budgets cycle-to-cycle — net worth, accounts and the
          month view carry more weight for a glance. ── */}
      {insights?.safe_to_spend && (
        <SafeToSpendCard data={insights.safe_to_spend} today={localToday()} generatedAt={insights.generated_at} />
      )}

      {/* ── Top categories ──────────────────────────────────────── */}
      <SectionHeader label="Top categories" />
      <Card>
        {!loaded ? (
          <>
            <SkeletonBlock height={16} />
            <SkeletonBlock height={16} style={{ marginTop: space(3) }} />
            <SkeletonBlock height={16} style={{ marginTop: space(3) }} />
          </>
        ) : topCats.length === 0 ? (
          <Text style={type.small}>No spending recorded yet this month.</Text>
        ) : (
          topCats.map((c, i) => (
            <CategoryLine
              key={c.category}
              cat={c}
              max={maxCat}
              first={i === 0}
              onPress={() => drillIntoCategory(c.category)}
            />
          ))
        )}
      </Card>

      {/* ── Recent activity ─────────────────────────────────────── */}
      <SectionHeader label="Recent activity" />
      <Card padded={false}>
        {recent.length === 0 ? (
          <Text style={[type.small, { padding: layout.cardPad }]}>
            Nothing here yet — pull down to sync.
          </Text>
        ) : (
          recent.map((tx, i) => (
            <View
              key={tx.id}
              style={[styles.txWrap, i > 0 && styles.txDivider]}>
              <TransactionRow tx={tx} showAccount={false} />
            </View>
          ))
        )}
      </Card>
    </Screen>
  );
}

/**
 * Net worth, its 30-day change, and the history chart. While a finger is
 * on the chart, the numeral and chip describe the point under it.
 *
 * Its own component so that scrubbing re-renders only the hero, not the
 * whole dashboard.
 */
function NetWorthHero({
  net,
  delta,
  history,
  range,
  onRange,
}: {
  net: number | undefined;
  delta: number | null;
  history: NetWorthPoint[];
  range: number;
  onRange: (days: number) => void;
}) {
  const { colors, type } = useTheme();
  const styles = useStyles();
  const { hidden, mask } = useMask();
  const [scrub, setScrub] = useState<ScrubPoint | null>(null);

  const data = useMemo(() => history.map((p) => ({ x: p.date, y: p.net_worth })), [history]);
  const formatValue = useCallback((v: number) => mask(formatCurrencyWhole(v)), [mask]);

  const vsNow = scrub && net != null ? scrub.y - net : null;
  const chip =
    scrub && vsNow != null
      ? { change: vsNow, label: `${formatDate(String(scrub.x))} · ${formatDelta(vsNow)} vs now` }
      : delta != null
        ? { change: delta, label: `${delta >= 0 ? '▲' : '▼'} ${formatDelta(delta)} · 30d` }
        : null;

  return (
    <Animated.View entering={FadeInDown.duration(400)} style={styles.hero}>
      <Text style={type.caption}>Net worth</Text>
      <MoneyText value={scrub ? scrub.y : net} size="hero" whole style={{ marginTop: space(1) }} />
      {/* Keeps its height when empty, so the chart can't move mid-scrub. */}
      <View style={history.length >= 2 ? styles.heroChip : undefined}>
        {chip && (
          <Chip
            label={chip.label}
            tone={chip.change >= 0 ? 'income' : 'expense'}
            small
            money
            style={{ marginTop: space(2) }}
          />
        )}
      </View>
      {history.length >= 2 && (
        <>
          {/* Full bleed: escapes the screen padding. */}
          <LineChart
            data={data}
            height={120}
            trendColor
            scrubbable
            onScrub={setScrub}
            showEndDot
            surfaceColor={colors.bg}
            formatValue={formatValue}
            // The generated summary would speak the change in percent.
            accessibilityLabel={hidden ? 'Net worth chart, amounts hidden' : undefined}
            style={styles.heroChart}
          />
          {/* Range picker — snapshots sync 365 days back, so every
              option is answerable from the local mirror. */}
          <View style={styles.rangeRow}>
            {RANGES.map((r) => (
              <Chip
                key={r.key}
                label={r.label}
                small
                selected={range === r.key}
                onPress={() => onRange(r.key)}
              />
            ))}
          </View>
        </>
      )}
    </Animated.View>
  );
}

/**
 * Spending pace tile: this month's MTD spend vs the trailing N-month
 * average by the same day-of-month. Under pace (delta ≤ 0) reads green,
 * over reads red — for spending, below the usual curve is the good
 * outcome. Mirrors the web SpendingPace tile, minus the income line.
 */
function PaceCard({ pace }: { pace: SpendingPace }) {
  const { colors, type } = useTheme();
  const styles = useStyles();
  const { say } = useMask();
  const under = pace.delta <= 0;
  const tone = under ? 'income' : 'expense';
  const accent = under ? colors.income : colors.expense;
  const monthLabel = MONTH_NAMES[pace.month - 1] ?? '';
  const pctStr =
    pace.pct != null ? ` (${under ? '' : '+'}${pace.pct}%)` : '';
  const chipLabel = `${under ? '▼' : '▲'} ${formatCurrency(
    Math.abs(pace.delta),
  )}${pctStr} ${under ? 'under' : 'over'} pace`;

  return (
    <>
      <SectionHeader
        label="Spending pace"
        right={<Text style={type.small}>vs {pace.baselineWindow}-mo avg</Text>}
      />
      <Card>
        <View
          style={styles.paceHeader}
          accessibilityLabel={say(
            `${monthLabel} spending so far ${formatCurrency(
              pace.mtdTotal,
            )}, usual by day ${pace.today} ${formatCurrency(
              pace.baselineToDate,
            )}, ${chipLabel}`,
          )}>
          <View style={styles.paceHeaderCol}>
            <Text style={type.caption}>{monthLabel} so far</Text>
            <MoneyText
              value={pace.mtdTotal}
              size="title"
              style={{ marginTop: space(1) }}
            />
          </View>
          <View style={[styles.paceHeaderCol, { alignItems: 'flex-end' }]}>
            <Text style={type.caption}>usual by day {pace.today}</Text>
            <MoneyText
              value={pace.baselineToDate}
              size="title"
              tone="muted"
              style={{ marginTop: space(1) }}
            />
          </View>
        </View>
        <Chip
          label={chipLabel}
          tone={tone}
          small
          money
          style={{ marginTop: space(2), alignSelf: 'center' }}
        />
        <PaceChart
          points={pace.points}
          color={accent}
          style={{ marginTop: space(3) }}
        />
        {pace.projected != null && (
          <>
            <View style={styles.divider} />
            <MaskedText style={type.small}>
              Proj. {formatCurrency(pace.projected)} vs usual{' '}
              {formatCurrency(pace.baselineFull)}
            </MaskedText>
          </>
        )}
      </Card>
    </>
  );
}

function FlowRow({
  label,
  amount,
  max,
  color,
  negative = false,
}: {
  label: string;
  amount: number;
  max: number;
  color: string;
  negative?: boolean;
}) {
  const { type } = useTheme();
  const styles = useStyles();
  return (
    <View style={styles.flowRow}>
      <View style={styles.flowHeader}>
        <Text style={type.body}>{label}</Text>
        <MoneyText
          value={negative ? -amount : amount}
          size="body"
          tone={negative ? 'expense' : 'income'}
          signed={amount > 0}
        />
      </View>
      <ProgressBar
        progress={amount / max}
        color={color}
        height={5}
        style={{ marginTop: space(1.5) }}
      />
    </View>
  );
}

/** "in 5d" / "today" / "3d overdue" — red when overdue, amber inside 3 days. */
function dueLabel(days: number, colors: Palette): { text: string; color: string } {
  if (days < 0) return { text: `${-days}d overdue`, color: colors.expense };
  if (days === 0) return { text: 'due today', color: colors.expense };
  if (days <= 3) return { text: `in ${days}d`, color: colors.warning };
  return { text: `in ${days}d`, color: colors.textMuted };
}

function BillLine({ bill, first }: { bill: UpcomingBillRow; first: boolean }) {
  const { colors, type } = useTheme();
  const styles = useStyles();
  const { mask, say } = useMask();
  const due = dueLabel(bill.days_until, colors);
  return (
    <View
      style={[styles.billRow, !first && { marginTop: space(3.5) }]}
      accessibilityLabel={`${bill.account_name}, ${bill.amount != null ? say(formatCurrency(bill.amount)) : 'amount unknown'}, ${due.text}`}>
      <View style={{ flex: 1, minWidth: 0 }}>
        <Text style={type.body} numberOfLines={1}>
          {bill.account_name}
        </Text>
        <Text style={[type.small, { marginTop: space(0.5) }]}>
          {bill.kind === 'mortgage' ? 'Mortgage' : 'Credit card'}
          {bill.note ? ` · ${mask(bill.note)}` : ''}
        </Text>
      </View>
      <View style={{ alignItems: 'flex-end' }}>
        <MoneyText value={bill.amount} size="body" />
        <Text style={[type.small, { color: due.color, marginTop: space(0.5), fontWeight: '600' }]}>
          {due.text}
        </Text>
      </View>
    </View>
  );
}

/** One budget category: name, spent vs limit, tone-shifted bar
 *  (green under 80%, amber under 100%, red over). */
function BudgetLine({ row, first }: { row: { category: string; limit_amount: number; spent: number; pct: number }; first: boolean }) {
  const { colors, type } = useTheme();
  const styles = useStyles();
  const { say } = useMask();
  const over = row.pct > 1;
  const near = row.pct > 0.8 && !over;
  const barColor = over ? colors.expense : near ? colors.warning : colors.income;
  return (
    <View
      style={[styles.flowRow, !first && { marginTop: space(1) }]}
      accessibilityLabel={`${row.category} budget, ${say(`${formatCurrency(row.spent)} of ${formatCurrency(row.limit_amount)}`)} spent`}>
      <View style={styles.flowHeader}>
        <Text style={type.body} numberOfLines={1}>
          {row.category}
        </Text>
        <MaskedText style={[type.small, over && { color: colors.expense, fontWeight: '700' }]}>
          {formatCurrency(row.spent)} / {formatCurrency(row.limit_amount)}
          {over ? '  over' : ''}
        </MaskedText>
      </View>
      <ProgressBar
        progress={Math.min(row.pct, 1)}
        color={barColor}
        height={5}
        style={{ marginTop: space(1.5) }}
      />
    </View>
  );
}

function CategoryLine({
  cat,
  max,
  first,
  onPress,
}: {
  cat: CategoryTotal;
  max: number;
  first: boolean;
  onPress?: () => void;
}) {
  const { colors, type } = useTheme();
  const styles = useStyles();
  const { say } = useMask();
  const glyph = categoryGlyph(cat.category, colors);
  return (
    <Pressable
      onPress={onPress}
      style={({ pressed }) => [
        styles.catRow,
        !first && { marginTop: space(3.5) },
        pressed && { opacity: 0.6 },
      ]}
      accessibilityRole="button"
      accessibilityHint="Shows this category's transactions"
      accessibilityLabel={`${cat.category}, ${say(formatCurrency(cat.total))} this month`}>
      <View style={[styles.catGlyph, { backgroundColor: glyph.bg }]}>
        {glyph.emoji ? (
          <Text style={{ fontSize: 14 }}>{glyph.emoji}</Text>
        ) : (
          <Text style={{ fontSize: 13, fontWeight: '700', color: glyph.fg }}>
            {glyph.initial}
          </Text>
        )}
      </View>
      <View style={styles.catMiddle}>
        <View style={styles.catHeader}>
          <Text style={type.body} numberOfLines={1}>
            {cat.category}
          </Text>
          <MoneyText value={cat.total} size="small" tone="muted" />
        </View>
        <ProgressBar
          progress={cat.total / max}
          color={colors.accent}
          height={4}
          style={{ marginTop: space(1.5) }}
        />
      </View>
    </Pressable>
  );
}

const useStyles = makeStyles(({ colors }) => ({
  hero: {
    paddingTop: space(3),
  },
  heroChip: { minHeight: space(2) + 24 },
  heroChart: {
    marginTop: space(3),
    marginHorizontal: -layout.screenPad,
  },
  rangeRow: {
    flexDirection: 'row',
    gap: space(2),
    marginTop: space(2),
  },
  billRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space(3),
  },
  divider: {
    height: StyleSheet.hairlineWidth,
    backgroundColor: colors.border,
    marginVertical: space(3),
  },
  paceHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'flex-start',
    gap: space(3),
  },
  paceHeaderCol: {
    flex: 1,
    minWidth: 0,
  },
  netRow: {
    flexDirection: 'row',
    alignItems: 'baseline',
    justifyContent: 'space-between',
  },
  flowRow: {
    marginBottom: space(3),
  },
  flowHeader: {
    flexDirection: 'row',
    alignItems: 'baseline',
    justifyContent: 'space-between',
  },
  catRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  catGlyph: {
    width: 30,
    height: 30,
    borderRadius: 15,
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: space(3),
  },
  catMiddle: {
    flex: 1,
    flexShrink: 1,
    minWidth: 0,
  },
  catHeader: {
    flexDirection: 'row',
    alignItems: 'baseline',
    justifyContent: 'space-between',
    gap: space(3),
  },
  txWrap: {
    paddingHorizontal: layout.cardPad,
  },
  txDivider: {
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.border,
  },
}));
