/**
 * The Trading tab: the bot's orders waiting for an answer, what became of the
 * recent ones, and what it holds.
 *
 * Unlike the rest of the app this screen isn't a copy: it asks the laptop
 * each time, and again every few seconds while it is open. When the laptop
 * can't be reached there are no buttons, only the reason.
 */
import { useFocusEffect } from '@react-navigation/native';
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { AppState, Pressable, StyleSheet, Text, View } from 'react-native';
import { requestPermission } from '../alerts/notify';
import { setOrderAlertsEnabled } from '../alerts/scheduler';
import Card from '../components/Card';
import Chip from '../components/Chip';
import EmptyState from '../components/EmptyState';
import MaskedText from '../components/MaskedText';
import MoneyText from '../components/MoneyText';
import Screen from '../components/Screen';
import SectionHeader from '../components/SectionHeader';
import SkeletonBlock from '../components/SkeletonBlock';
import { Note } from '../investing/parts';
import { useMask } from '../privacy';
import TextButton, { PrimaryButton } from '../spending/TextButton';
import { formatCurrency, formatRelative, layout, makeStyles, space, useTheme } from '../theme';
import type { Action } from '../trading/api';
import DecideSheet, { type Choice } from '../trading/DecideSheet';
import { botLine, secondsLeft, STATE_LABEL, timeLeftText } from '../trading/logic';
import ScanCode from '../trading/ScanCode';
import { refreshPositions, refreshTrading, useTradingStore, waitingNow, type TradingStatus } from '../trading/store';
import type { Order, Position } from '../trading/types';

const EVERY_MS = 15_000;

export default function AgentTradingScreen() {
  const trading = useTradingStore();
  const { status, data, fetchedAt, canApprove, positions } = trading;
  const [choice, setChoice] = useState<Choice | null>(null);
  const [scanning, setScanning] = useState(false);
  const [now, setNow] = useState(Date.now());

  useFocusEffect(
    useCallback(() => {
      const look = () => {
        setNow(Date.now());
        if (AppState.currentState === 'active') refreshTrading();
      };
      look();
      refreshPositions();
      const timer = setInterval(look, EVERY_MS);
      return () => clearInterval(timer);
    }, []),
  );
  // Anything that moved an order may have changed what the bot holds.
  const settled = data?.recent.map((o) => o.id + o.state).join();
  useEffect(() => {
    if (settled) refreshPositions();
  }, [settled]);

  const live = status === 'ready' && data != null;
  const waiting = live ? waitingNow(trading, Math.max(now, fetchedAt)) : [];
  const open = (order: Order, action: Action) => setChoice({ order, action, fetchedAt });

  async function allowed() {
    setScanning(false);
    refreshTrading();
    if (await requestPermission()) await setOrderAlertsEnabled(true);
  }

  return (
    <Screen title="Trading">
      {status === 'loading' ? (
        <Loading />
      ) : !live ? (
        <EmptyState icon="🤖" {...WHY_NOT[status === 'ready' ? 'error' : status]} />
      ) : (
        <>
          <BotCard line={botLine(data.bot)} />
          <SectionHeader label="Waiting for you" />
          {waiting.length === 0 ? (
            <Card>
              <Quiet text="No orders are waiting." />
            </Card>
          ) : (
            <View style={{ gap: space(3) }}>
              {waiting.map((o) => (
                <WaitingOrder
                  key={o.id}
                  order={o}
                  seconds={secondsLeft(o, fetchedAt, Math.max(now, fetchedAt))}
                  canDecide={canApprove}
                  onDecide={open}
                />
              ))}
            </View>
          )}
          {canApprove ? null : <TurnOn onScan={() => setScanning(true)} />}
          {positions && positions.positions.length > 0 ? (
            <>
              <SectionHeader label="What the bot holds" />
              <Card padded={false}>
                {positions.positions.map((p, i) => <Holding key={p.ticker} position={p} first={i === 0} />)}
              </Card>
              <Note>
                {positions.prices === 'live'
                  ? 'At current Robinhood prices.'
                  : "Robinhood couldn't be read, so these are the bot's last known prices."}
              </Note>
            </>
          ) : null}
          {data.recent.length > 0 ? (
            <>
              <SectionHeader label="Last 7 days" />
              <Card padded={false}>
                {data.recent.map((o, i) => <RecentOrder key={o.id} order={o} first={i === 0} />)}
              </Card>
            </>
          ) : null}
        </>
      )}
      <DecideSheet
        choice={choice}
        placesOrders={data?.bot.places_orders ?? false}
        onClose={() => setChoice(null)}
      />
      <ScanCode visible={scanning} onClose={() => setScanning(false)} onDone={allowed} />
    </Screen>
  );
}

const WHY_NOT: Record<Exclude<TradingStatus, 'loading' | 'ready'>, { title: string; message: string }> = {
  offline: {
    title: "Can't reach your laptop",
    message: 'Orders can only be seen and approved while your laptop answers. It has to be awake. Away from home, Tailscale has to be on.',
  },
  demo: {
    title: 'Off in demo mode',
    message: 'These would be your real orders. Turn demo mode off in Settings to see them.',
  },
  old_laptop: {
    title: 'Your laptop needs an update',
    message: "The Tusk Ledger running there doesn't have this yet.",
  },
  error: { title: "Your laptop couldn't answer", message: 'Pull down to try again.' },
};

function BotCard({ line }: { line: ReturnType<typeof botLine> }) {
  const { type, colors } = useTheme();
  const color = line.tone === 'neutral' ? colors.textMuted : colors[line.tone];
  return (
    <Card>
      <Text style={[type.h2, { color }]}>{line.title}</Text>
      <Text style={[type.small, { marginTop: space(1) }]}>{line.detail}</Text>
    </Card>
  );
}

function WaitingOrder({ order, seconds, canDecide, onDecide }: {
  order: Order;
  seconds: number;
  canDecide: boolean;
  onDecide(order: Order, action: Action): void;
}) {
  const { type, colors } = useTheme();
  const styles = useStyles();
  const again = order.state === 'try_again';
  return (
    <Card>
      <MaskedText style={type.h2}>{order.terms}</MaskedText>
      {order.about != null ? (
        <MaskedText style={[type.small, styles.line]}>{`About ${formatCurrency(order.about)} in total`}</MaskedText>
      ) : null}
      {order.why ? <MaskedText style={[type.body, styles.line]}>{order.why}</MaskedText> : null}
      {order.cautions.map((c) => (
        <MaskedText key={c} style={[type.body, styles.line, { color: colors.warning }]}>{c}</MaskedText>
      ))}
      {again ? (
        <Text style={[type.body, styles.line, { color: colors.expense }]}>
          You approved this, but Robinhood turned it down. Nothing was placed.
        </Text>
      ) : null}
      <Text style={[type.small, styles.line]}>{timeLeftText(seconds)}</Text>
      {canDecide ? (
        <View style={styles.buttons}>
          {again ? null : <TextButton label="Reject" spoken={`Reject ${order.ticker}`} onPress={() => onDecide(order, 'reject')} />}
          <View style={styles.approve}>
            <PrimaryButton label={again ? 'Try again' : 'Approve'} onPress={() => onDecide(order, 'approve')} />
          </View>
        </View>
      ) : null}
    </Card>
  );
}

function TurnOn({ onScan }: { onScan(): void }) {
  const { type } = useTheme();
  const styles = useStyles();
  return (
    <>
      <SectionHeader label="Approve from this phone" />
      <Card>
        <Text style={type.body}>
          This phone can see orders but not answer them yet. On your laptop, open Agent Trading, find “Approve from your phone” and choose this phone. Then scan the code it shows.
        </Text>
        <View style={styles.scan}>
          <PrimaryButton label="Scan code" onPress={onScan} />
        </View>
      </Card>
    </>
  );
}

/** A row that opens its details underneath when tapped. */
function Expandable({ label, first, row, children }: {
  label: string;
  first: boolean;
  row: ReactNode;
  children: ReactNode;
}) {
  const styles = useStyles();
  const [open, setOpen] = useState(false);
  return (
    <View style={!first && styles.divider}>
      <Pressable
        onPress={() => setOpen(!open)}
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        accessibilityLabel={label}
        style={({ pressed }) => [styles.row, pressed && styles.pressed]}>
        {row}
        <Text style={[styles.chevron, open && styles.chevronOpen]}>›</Text>
      </Pressable>
      {open ? <View style={styles.details}>{children}</View> : null}
    </View>
  );
}

function Fact({ label, value }: { label: string; value: string }) {
  const { type } = useTheme();
  const styles = useStyles();
  return (
    <View style={styles.fact}>
      <Text style={type.small}>{label}</Text>
      <MaskedText style={type.body}>{value}</MaskedText>
    </View>
  );
}

function Holding({ position: p, first }: { position: Position; first: boolean }) {
  const { type } = useTheme();
  const styles = useStyles();
  const { say } = useMask();
  return (
    <Expandable
      label={`${p.ticker}. ${say(formatCurrency(p.market_value))}`}
      first={first}
      row={
        <>
          <View style={styles.text}>
            <Text style={type.body}>{p.ticker}</Text>
            <MaskedText style={type.small}>{`${formatCurrency(p.mark)} each`}</MaskedText>
          </View>
          <View style={styles.right}>
            <MoneyText value={p.market_value} />
            <MoneyText value={p.unrealized} size="small" tone="auto" signed />
          </View>
        </>
      }>
      <Fact label="Shares" value={p.qty.toLocaleString(undefined, { maximumFractionDigits: 6 })} />
      <Fact label="Average cost" value={formatCurrency(p.avg_cost)} />
      <Fact label="Stop price" value={p.stop_price != null ? formatCurrency(p.stop_price) : 'Not set yet'} />
      {p.stop_price != null ? (
        <Text style={type.small}>If the price falls to the stop, the bot proposes selling. You still have to approve it.</Text>
      ) : null}
    </Expandable>
  );
}

function RecentOrder({ order, first }: { order: Order; first: boolean }) {
  const { type, colors } = useTheme();
  const styles = useStyles();
  const { say } = useMask();
  const { label, tone } = STATE_LABEL[order.state];
  return (
    <Expandable
      label={`${say(order.terms)}. ${label}`}
      first={first}
      row={
        <>
          <View style={styles.text}>
            <MaskedText style={type.body}>{order.terms}</MaskedText>
            <Text style={type.small}>{formatRelative(order.decided_at ?? order.created_at)}</Text>
          </View>
          <Chip small label={label} tone={tone} />
        </>
      }>
      {order.about != null ? <Fact label="About" value={formatCurrency(order.about)} /> : null}
      <Fact label="Proposed" value={formatRelative(order.created_at)} />
      {order.why ? <MaskedText style={type.body}>{order.why}</MaskedText> : null}
      {order.cautions.map((c) => (
        <MaskedText key={c} style={[type.body, { color: colors.warning }]}>{c}</MaskedText>
      ))}
    </Expandable>
  );
}

function Quiet({ text }: { text: string }) {
  const { type } = useTheme();
  return <Text style={type.small}>{text}</Text>;
}

function Loading() {
  return (
    <View accessible accessibilityLabel="Loading" style={{ gap: space(4) }}>
      <SkeletonBlock height={72} />
      <SkeletonBlock height={160} />
      <SkeletonBlock height={120} />
    </View>
  );
}

const useStyles = makeStyles(({ colors }) => ({
  line: { marginTop: space(2) },
  buttons: { flexDirection: 'row', alignItems: 'center', gap: space(6), marginTop: space(4) },
  approve: { flex: 1 },
  scan: { marginTop: space(4) },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space(3),
    minHeight: layout.minTouch,
    paddingHorizontal: layout.cardPad,
    paddingVertical: space(3),
  },
  divider: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border },
  text: { flex: 1, minWidth: 0 },
  right: { alignItems: 'flex-end' },
  pressed: { opacity: 0.6 },
  chevron: { fontSize: 20, color: colors.textFaint },
  chevronOpen: { transform: [{ rotate: '90deg' }] },
  details: { gap: space(2), paddingHorizontal: layout.cardPad, paddingBottom: space(4) },
  fact: { flexDirection: 'row', justifyContent: 'space-between', gap: space(3) },
}));
