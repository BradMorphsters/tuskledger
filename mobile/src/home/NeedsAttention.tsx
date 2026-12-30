/**
 * The short list of things that deserve a look today, or one quiet row
 * when there are none. The rules are in attention.ts.
 */
import { memo, useMemo, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import Card from '../components/Card';
import MaskedText from '../components/MaskedText';
import SectionHeader from '../components/SectionHeader';
import type { HomeData } from '../db/homeQueries';
import { useMask } from '../privacy';
import { useTradingStore, waitingNow } from '../trading/store';
import { useSyncStore } from '../sync/manager';
import {
  formatDate,
  layout,
  makeStyles,
  maxDisplayFontScale,
  type Palette,
  space,
  useTheme,
} from '../theme';
import {
  type AttentionItem,
  type AttentionSeverity,
  type AttentionTarget,
  buildAttention,
  isoDay,
} from './attention';
import { ATTENTION_ROWS, Chevron, ExpandRow } from './parts';

const DAY_MS = 86_400_000;

interface Props {
  data: HomeData;
  onOpen: (target: AttentionTarget) => void;
}

function NeedsAttention({ data, onOpen }: Props) {
  const lastSyncedAt = useSyncStore((s) => s.lastSyncedAt);
  const trading = useTradingStore();
  const [expanded, setExpanded] = useState(false);
  const items = useMemo(
    () =>
      buildAttention(
        {
          bills: data.bills,
          budget: data.budget,
          pace: data.pace,
          accounts: data.accounts,
          charges: data.charges,
          lastSyncedAt,
          orders: waitingNow(trading),
        },
        data.now,
      ),
    [data, lastSyncedAt, trading],
  );
  const shown = expanded ? items : items.slice(0, ATTENTION_ROWS);

  return (
    <>
      <SectionHeader label="Needs attention" />
      <Card padded={false}>
        {items.length === 0 ? (
          <AllClear lastSyncedAt={lastSyncedAt} now={data.now} />
        ) : (
          shown.map((item, i) => <Row key={item.id} item={item} first={i === 0} onOpen={onOpen} />)
        )}
        {items.length > ATTENTION_ROWS && (
          <ExpandRow count={items.length} expanded={expanded} onToggle={() => setExpanded((e) => !e)} />
        )}
      </Card>
    </>
  );
}

export default memo(NeedsAttention);

function Row({
  item,
  first,
  onOpen,
}: {
  item: AttentionItem;
  first: boolean;
  onOpen: (target: AttentionTarget) => void;
}) {
  const { type } = useTheme();
  const styles = useStyles();
  const { say } = useMask();
  return (
    <Pressable
      onPress={() => onOpen(item.target)}
      accessibilityRole="button"
      accessibilityLabel={`${item.severity === 'urgent' ? 'Urgent. ' : ''}${item.title}. ${say(item.detail)}`}
      style={({ pressed }) => [styles.row, !first && styles.divider, pressed && styles.pressed]}>
      <Glyph severity={item.severity} />
      <View style={styles.text}>
        <Text style={[type.body, styles.title]} numberOfLines={1}>
          {item.title}
        </Text>
        <MaskedText style={type.small} numberOfLines={2}>
          {item.detail}
        </MaskedText>
      </View>
      <Chevron />
    </Pressable>
  );
}

function AllClear({ lastSyncedAt, now }: { lastSyncedAt: string | null; now: Date }) {
  const { type } = useTheme();
  const styles = useStyles();
  // Don't vouch for today on the strength of old data.
  const synced = lastSyncedAt ? new Date(lastSyncedAt) : null;
  const old = synced != null && now.getTime() - synced.getTime() > DAY_MS;
  const detail = old ? `As of the last sync, ${formatDate(isoDay(synced))}` : 'Nothing needs a look today';
  return (
    <View style={styles.row} accessible accessibilityLabel={`All clear. ${detail}`}>
      <Glyph severity="clear" />
      <View style={styles.text}>
        <Text style={type.body} numberOfLines={1}>
          All clear
        </Text>
        <Text style={type.small} numberOfLines={1}>
          {detail}
        </Text>
      </View>
    </View>
  );
}

/** Told apart by shape and fill as well as colour. */
const glyphs = (c: Palette): Record<AttentionSeverity | 'clear', { mark: string; fg: string; bg: string }> => ({
  urgent: { mark: '!', fg: c.surface, bg: c.expense },
  warn: { mark: '!', fg: c.warning, bg: c.warningBg },
  info: { mark: 'i', fg: c.accent, bg: c.accentBg },
  clear: { mark: '✓', fg: c.income, bg: c.incomeBg },
});

function Glyph({ severity }: { severity: AttentionSeverity | 'clear' }) {
  const { colors } = useTheme();
  const styles = useStyles();
  const g = glyphs(colors)[severity];
  return (
    <View style={[styles.glyph, { backgroundColor: g.bg }]}>
      <Text style={[styles.mark, { color: g.fg }]} maxFontSizeMultiplier={maxDisplayFontScale}>
        {g.mark}
      </Text>
    </View>
  );
}

const useStyles = makeStyles(({ colors }) => ({
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: layout.minTouch + space(4),
    paddingHorizontal: layout.cardPad,
    paddingVertical: space(2.5),
  },
  divider: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border },
  pressed: { opacity: 0.6 },
  glyph: {
    width: 28,
    height: 28,
    borderRadius: 14,
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: space(3),
  },
  mark: { fontSize: 15, fontWeight: '800' },
  text: { flex: 1, minWidth: 0 },
  title: { fontWeight: '600' },
}));
