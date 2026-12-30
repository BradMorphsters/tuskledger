/** Agent Trading's rules and wording. Pure, so scripts/test-trading.mjs can run it. */
import type { Bot, Order, OrderState } from './types';

/** The code on the laptop's Agent Trading page, or null for any other QR code. */
export function parseApprovalCode(text: string): { phone: number; key: string } | null {
  const m = /^tuskledger:\/\/approvals\?phone=(\d+)&key=([\w-]{43})$/.exec(text.trim());
  return m ? { phone: Number(m[1]), key: m[2] } : null;
}

/** Counted from when the laptop answered, so the phone's clock doesn't matter. */
export function secondsLeft(order: Order, fetchedAt: number, now: number): number {
  return Math.max(0, Math.round(order.seconds_left - (now - fetchedAt) / 1000));
}

export function timeLeftText(seconds: number): string {
  if (seconds <= 0) return 'Too old to approve now';
  const min = Math.ceil(seconds / 60);
  if (min < 60) return `${min} min left to approve`;
  const h = Math.floor(min / 60);
  return `${h} h${min % 60 ? ` ${min % 60} min` : ''} left to approve`;
}

export type Tone = 'income' | 'expense' | 'warning' | 'neutral';

export const STATE_LABEL: Record<OrderState, { label: string; tone: Tone }> = {
  waiting: { label: 'Waiting', tone: 'warning' },
  try_again: { label: 'Not placed', tone: 'expense' },
  placing: { label: 'Sending', tone: 'warning' },
  sent: { label: 'Sent, not filled yet', tone: 'warning' },
  partly_filled: { label: 'Partly filled', tone: 'income' },
  filled: { label: 'Filled', tone: 'income' },
  unfilled: { label: 'Ended unfilled', tone: 'neutral' },
  unknown: { label: 'Check Robinhood', tone: 'expense' },
  not_placed: { label: 'Not placed', tone: 'neutral' },
  rejected: { label: 'Rejected', tone: 'neutral' },
  expired: { label: 'Expired', tone: 'neutral' },
};

/** What to say after a decision. `reason` is the laptop's, when it has one. */
export function outcomeText(outcome: OrderState, reason = ''): { title: string; body: string; tone: Tone } {
  switch (outcome) {
    case 'filled':
      return { title: 'Order filled', body: 'Robinhood has filled it.', tone: 'income' };
    case 'partly_filled':
      return { title: 'Partly filled', body: 'Robinhood has filled some of it. The rest is still open.', tone: 'income' };
    case 'sent':
    case 'placing':
      return { title: 'Order sent', body: "Robinhood has it. It hasn't filled yet.", tone: 'warning' };
    case 'rejected':
      return { title: 'Order rejected', body: 'It will not be placed.', tone: 'neutral' };
    case 'try_again':
    case 'not_placed':
      return { title: 'Not placed', body: reason || 'Robinhood turned it down. Nothing was placed.', tone: 'expense' };
    case 'unfilled':
      return { title: 'Ended unfilled', body: 'The order closed without buying or selling anything.', tone: 'neutral' };
    case 'unknown':
      return {
        title: 'Check Robinhood',
        body: "The laptop didn't get a clear answer, so the order may or may not have gone through. Look in the Robinhood app before doing anything else.",
        tone: 'expense',
      };
    default:
      return { title: 'Still waiting', body: "It didn't go through. Nothing was sent.", tone: 'warning' };
  }
}

/** Has this state settled what a lost connection left open? */
export const isAnswer = (s: OrderState) => s !== 'waiting' && s !== 'placing';

function clock(hhmm: string): string {
  const [h, m] = hhmm.split(':').map(Number);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return hhmm;
  return `${h % 12 || 12}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
}

export function botLine(bot: Bot): { title: string; detail: string; tone: Tone } {
  if (!bot.connected) {
    return { title: 'Not connected to Robinhood', detail: 'Connect it on the Agent Trading page on your laptop.', tone: 'expense' };
  }
  if (bot.state === 'halted') {
    return { title: 'Stopped after a loss', detail: 'It will not buy until you re-arm it on your laptop.', tone: 'expense' };
  }
  if (bot.state === 'paused') {
    return { title: 'Paused', detail: 'Nothing can be placed until you resume it on your laptop.', tone: 'warning' };
  }
  const when = bot.automatic
    ? `Looks for trades at ${clock(bot.daily_time_et)} Eastern on market days.`
    : 'It looks for trades when you run it on your laptop.';
  return {
    title: 'Running',
    detail: bot.places_orders ? when : `${when} Orders are not sent to Robinhood.`,
    tone: 'income',
  };
}

/** Spoken with the Trading tab. */
export function summaryLine(waiting: number): string {
  if (waiting === 0) return 'No orders waiting';
  return waiting === 1 ? '1 order waiting for you' : `${waiting} orders waiting for you`;
}
