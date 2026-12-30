/**
 * The last look before an order goes out. Always shows the real figures,
 * also with "Hide amounts" on: nobody should approve what they can't read.
 * Approve then asks for Face ID, or the passcode.
 */
import { useEffect, useState } from 'react';
import { ActivityIndicator, Text, View } from 'react-native';
import { haptic } from '../haptics';
import { authenticate } from '../privacy';
import BottomSheet from '../spending/BottomSheet';
import TextButton, { PrimaryButton } from '../spending/TextButton';
import { formatCurrency, space, useTheme } from '../theme';
import { type Action, decide, Refused, Unsure } from './api';
import { outcomeText, secondsLeft, timeLeftText, type Tone } from './logic';
import { refreshTrading } from './store';
import type { Order } from './types';

export interface Choice {
  order: Order;
  action: Action;
  /** When the order was fetched, for the time left. */
  fetchedAt: number;
}

interface Props {
  choice: Choice | null;
  /** False: an approval places nothing. */
  placesOrders: boolean;
  onClose(): void;
}

interface Message { title: string; body: string; tone: Tone }

function failure(e: unknown): Message {
  if (e instanceof Unsure) return { title: 'Check Robinhood', body: e.message, tone: 'expense' };
  if (e instanceof Refused) return { title: 'Nothing was sent', body: e.message, tone: 'warning' };
  return {
    title: "Can't reach your laptop",
    body: 'Nothing was sent. Orders can only be approved while your laptop answers. Away from home, check that Tailscale is on.',
    tone: 'warning',
  };
}

function authFailure(error?: string): Message | null {
  if (error === 'user_cancel' || error === 'system_cancel' || error === 'app_cancel') return null;
  const body = error === 'passcode_not_set' || error === 'not_enrolled'
    ? 'Set a passcode in iPhone Settings first. Without one, anyone holding this phone could approve orders.'
    : "Your phone couldn't confirm it was you.";
  return { title: 'Nothing was sent', body, tone: 'warning' };
}

export default function DecideSheet({ choice, placesOrders, onClose }: Props) {
  const { type, colors } = useTheme();
  // Kept through the closing animation.
  const [shown, setShown] = useState<Choice | null>(choice);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<Message | null>(null);
  useEffect(() => {
    if (!choice) return;
    setShown(choice);
    setMessage(null);
  }, [choice]);
  if (!shown) return null;
  const { order, action, fetchedAt } = shown;
  const approving = action === 'approve';

  async function go() {
    if (busy) return;
    setBusy(true);
    try {
      if (approving) {
        const auth = await authenticate(order.terms);
        if (!auth.ok) {
          setMessage(authFailure(auth.error));
          return;
        }
      }
      const done = await decide(order, action);
      const said = outcomeText(done.outcome, done.reason);
      setMessage(said);
      if (said.tone === 'income' || done.outcome === 'sent') haptic.success();
      else if (said.tone === 'expense') haptic.error();
    } catch (e) {
      setMessage(failure(e));
      haptic.warning();
    } finally {
      setBusy(false);
      refreshTrading();
    }
  }

  // Closing wouldn't stop a request that is on its way, so don't pretend.
  const close = busy ? () => {} : onClose;
  const tones: Record<Tone, string> = {
    income: colors.income, expense: colors.expense, warning: colors.warning, neutral: colors.text,
  };

  return (
    <BottomSheet
      visible={choice !== null}
      onClose={close}
      title={approving ? 'Approve order' : 'Reject order'}
      footer={
        busy ? (
          <View style={{ minHeight: 48, justifyContent: 'center' }}>
            <ActivityIndicator color={colors.accent} accessibilityLabel="Sending" />
          </View>
        ) : message ? (
          <PrimaryButton label="Done" onPress={onClose} />
        ) : (
          <View style={{ gap: space(4), alignItems: 'stretch' }}>
            <PrimaryButton label={approving ? 'Approve' : 'Reject'} onPress={go} />
            <View style={{ alignItems: 'center' }}>
              <TextButton label="Not now" onPress={onClose} />
            </View>
          </View>
        )
      }>
      <Text style={[type.h1, { marginTop: space(2) }]}>{order.terms}</Text>
      {order.about != null ? (
        <Text style={[type.body, { marginTop: space(2), color: colors.textMuted }]}>
          {`About ${formatCurrency(order.about)} in total`}
        </Text>
      ) : null}
      {message ? (
        <View style={{ marginTop: space(5) }} accessibilityLiveRegion="assertive">
          <Text style={[type.h2, { color: tones[message.tone] }]}>{message.title}</Text>
          <Text style={[type.body, { marginTop: space(1) }]}>{message.body}</Text>
        </View>
      ) : (
        <>
          {order.cautions.map((c) => (
            <Text key={c} style={[type.body, { marginTop: space(3), color: colors.warning }]}>{c}</Text>
          ))}
          <Text style={[type.body, { marginTop: space(4) }]}>
            {!approving
              ? 'It will not be placed. The bot may propose it again on a later run.'
              : placesOrders
                ? 'Approve sends this order to Robinhood right away, with real money.'
                : 'The bot is not set to place orders, so nothing will be sent to Robinhood.'}
          </Text>
          <Text style={[type.small, { marginTop: space(2) }]}>
            {timeLeftText(secondsLeft(order, fetchedAt, Date.now()))}
          </Text>
        </>
      )}
    </BottomSheet>
  );
}
