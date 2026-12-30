/** What /api/mobile/trading sends (backend/app/routers/mobile_trading.py). */

/**
 * waiting        needs Approve or Reject
 * try_again      approved, but Robinhood turned it down: nothing was placed
 * placing        on its way to Robinhood this moment
 * sent           Robinhood has it; not filled yet
 * partly_filled, filled
 * unfilled       it ended without filling, e.g. at the market close
 * unknown        it may have reached Robinhood; nobody should try again blindly
 * not_placed     approved, never placed, now too old
 */
export type OrderState =
  | 'waiting' | 'try_again' | 'placing' | 'sent' | 'partly_filled' | 'filled'
  | 'unfilled' | 'unknown' | 'not_placed' | 'rejected' | 'expired';

export interface Order {
  id: string;
  ticker: string;
  side: 'buy' | 'sell';
  /** The order in one line. The phone shows exactly this and signs it. */
  terms: string;
  /** Roughly what it comes to, in dollars. */
  about: number | null;
  why: string;
  cautions: string[];
  state: OrderState;
  seconds_left: number;
  created_at: string;
  decided_at: string | null;
}

export interface Bot {
  state: 'active' | 'paused' | 'halted';
  connected: boolean;
  /** False: an approval places nothing. */
  places_orders: boolean;
  automatic: boolean;
  /** 'HH:MM', US Eastern. */
  daily_time_et: string;
}

export interface TradingOverview {
  as_of: string;
  /** This phone has been allowed to approve. */
  can_approve: boolean;
  bot: Bot;
  waiting: Order[];
  recent: Order[];
}

export interface Position {
  ticker: string;
  qty: number;
  avg_cost: number;
  mark: number;
  market_value: number;
  unrealized: number;
  unrealized_pct: number;
  stop_price: number | null;
}

export interface Positions {
  /** 'log': Robinhood couldn't be read, so these are the bot's last known prices. */
  prices: 'live' | 'log';
  positions: Position[];
}

export interface Decided {
  outcome: OrderState;
  reason: string;
  order: Order;
}
