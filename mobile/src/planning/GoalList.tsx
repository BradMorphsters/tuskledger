/** Savings goals: open ones as cards, finished ones folded away below. */
import { useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import Card from '../components/Card';
import Chip from '../components/Chip';
import MaskedText from '../components/MaskedText';
import ProgressBar from '../components/ProgressBar';
import type { Goal } from '../docs/types';
import { monthYear } from '../format/dates';
import { haptic } from '../haptics';
import { useMask } from '../privacy';
import { localToday } from '../spending/months';
import { formatCurrencyWhole, layout, makeStyles, maxDisplayFontScale, space, useTheme } from '../theme';
import {
  fromToday, goalCounts, goalNeed, goalPace, goalPercent, goalProgress, goalStatus, splitGoals,
} from './math';
import { Note } from './parts';

const ICONS: Record<string, string> = {
  emergency_fund: '🛟', down_payment: '🏠', vacation: '✈️', retirement: '🌅', business: '💼',
};

export default function GoalList({ goals }: { goals: Goal[] }) {
  const { type } = useTheme();
  const styles = useStyles();
  const [showDone, setShowDone] = useState(false);
  const { open, done } = splitGoals(goals);
  const counts = goalCounts(goals);
  const today = localToday();
  const tiles = [
    { label: 'On track', n: counts.onTrack },
    { label: 'Behind', n: counts.behind },
    { label: 'Done', n: counts.done },
  ];
  return (
    <View style={styles.list}>
      <Card>
        <View style={styles.tiles}>
          {tiles.map((t) => (
            <View key={t.label} style={styles.tile} accessible accessibilityLabel={`${t.n} ${t.label.toLowerCase()}`}>
              <Text style={styles.count} maxFontSizeMultiplier={maxDisplayFontScale}>{t.n}</Text>
              <Text style={[type.small, styles.center]} maxFontSizeMultiplier={1.6}>{t.label}</Text>
            </View>
          ))}
        </View>
      </Card>
      {open.map((g) => <GoalCard key={g.id} goal={g} today={today} />)}
      {done.length > 0 ? (
        <Pressable
          onPress={() => {
            haptic.selection();
            setShowDone(!showDone);
          }}
          accessibilityRole="button"
          accessibilityState={{ expanded: showDone }}
          accessibilityLabel={`Completed goals, ${done.length}`}
          style={({ pressed }) => [styles.toggle, pressed && { opacity: 0.6 }]}>
          <Text style={type.h2}>{`Completed (${done.length})`}</Text>
          <Text style={styles.action}>{showDone ? 'Hide' : 'Show'}</Text>
        </Pressable>
      ) : null}
      {showDone ? done.map((g) => <GoalCard key={g.id} goal={g} today={today} />) : null}
      <Note>Add or change goals on the laptop. It decides what counts as on track, from the last 90 days.</Note>
    </View>
  );
}

function GoalCard({ goal: g, today }: { goal: Goal; today: string }) {
  const { colors, type } = useTheme();
  const styles = useStyles();
  const { say } = useMask();
  const status = goalStatus(g);
  const amount = `${formatCurrencyWhole(g.current_amount)} of ${formatCurrencyWhole(g.target_amount)}`;
  const percent = goalPercent(g);
  const when = g.target_date ? `Target ${monthYear(g.target_date)}, ${fromToday(today, g.target_date)}` : null;
  const need = goalNeed(g, today, formatCurrencyWhole);
  const pace = g.reached ? null : goalPace(g, formatCurrencyWhole);
  const projected = !g.reached && g.projected_date ? `At that pace, there in ${monthYear(g.projected_date)}` : null;
  const lines = [need, pace, projected].filter((l) => l !== null);
  const color = { income: colors.income, warning: colors.warning, neutral: colors.accent }[status.tone];
  return (
    <View
      accessible
      accessibilityLabel={say(
        [g.name, status.label, amount, percent, when, ...lines, g.notes].filter(Boolean).join('. '),
      )}>
      <Card>
        <View style={styles.head}>
          <Text style={styles.icon} maxFontSizeMultiplier={maxDisplayFontScale}>{ICONS[g.goal_type] ?? '🎯'}</Text>
          <Text style={[type.h2, styles.name]} numberOfLines={2}>{g.name}</Text>
          <Chip label={status.label} tone={status.tone} small />
        </View>
        <ProgressBar progress={goalProgress(g)} color={color} height={8} style={{ marginTop: space(3) }} />
        <View style={styles.amounts}>
          <MaskedText style={[type.body, styles.name]}>{amount}</MaskedText>
          <MaskedText style={styles.percent}>{percent}</MaskedText>
        </View>
        {when ? <Text style={[type.small, { marginTop: space(2) }]}>{when}</Text> : null}
        {lines.map((l) => <MaskedText key={l} style={[type.small, { marginTop: space(1) }]}>{l}</MaskedText>)}
        {g.notes ? (
          <MaskedText style={[type.small, styles.notes]} numberOfLines={3}>{g.notes}</MaskedText>
        ) : null}
      </Card>
    </View>
  );
}

const useStyles = makeStyles(({ colors, type }) => ({
  list: { gap: space(3) },
  tiles: { flexDirection: 'row', gap: space(3) },
  tile: { flex: 1, minWidth: 0, alignItems: 'center' },
  center: { textAlign: 'center' },
  count: { ...type.display, fontVariant: ['tabular-nums'] },
  toggle: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space(3),
    minHeight: layout.minTouch,
    marginTop: space(2),
  },
  action: { ...type.small, color: colors.accent, fontWeight: '600' },
  head: { flexDirection: 'row', alignItems: 'center', gap: space(2) },
  icon: { fontSize: 20 },
  name: { flex: 1, minWidth: 0 },
  amounts: { flexDirection: 'row', alignItems: 'baseline', gap: space(3), marginTop: space(2) },
  percent: { ...type.body, fontWeight: '600', textAlign: 'right', fontVariant: ['tabular-nums'] },
  notes: { marginTop: space(2), fontStyle: 'italic' },
}));
