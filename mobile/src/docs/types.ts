/**
 * The laptop-computed documents behind the secondary screens: the contract
 * with GET /api/mobile/docs. Mirrors backend/app/services/mobile_docs.py,
 * where each document is built from the function its web page uses.
 *
 * Conventions
 *   - Dates are local 'YYYY-MM-DD'. Money is a plain number of dollars, and
 *     `amount`s are positive: `direction` or the field name says which way.
 *   - Fields ending in `_pct` are already percentages (25.9). Every other
 *     rate or share is a fraction (0.0613).
 *   - `null` means the laptop doesn't know. Never show it as zero.
 */

export interface DocData {
  recurring: RecurringDoc;
  cashflow: CashFlowDoc;
  loans: LoansDoc;
  goals: GoalsDoc;
  paychecks: PaychecksDoc;
  retirement: RetirementDoc;
  investments: InvestmentsDoc;
  research: ResearchDoc;
  bills: BillsDoc;
  account_history: AccountHistoryDoc;
}

export type DocKey = keyof DocData;

export type DocWire =
  | { ok: true; version: number; ms: number; data: unknown }
  | { ok: false; error: string };

export interface DocsResponse {
  docs_version: number;
  /** UTC without a zone; formatRelative() reads it correctly. */
  generated_at: string;
  as_of: string;
  docs: Record<string, DocWire>;
}

export interface DatedBalance {
  date: string;
  balance: number;
}

// ─── recurring ───────────────────────────────────────────────────────

/** Income includes 'four-weekly' and 'semi-monthly'; bills never do. */
export type Cadence =
  | 'weekly'
  | 'bi-weekly'
  | 'four-weekly'
  | 'semi-monthly'
  | 'monthly'
  | 'quarterly'
  | 'annual';

export interface RecurringItem {
  /** Unique in the list, but not always the name the mirror uses. */
  merchant: string;
  category: string;
  kind: 'subscription' | 'bill' | 'other' | 'salary' | 'income';
  is_income: boolean;
  cadence: Cadence;
  /** Typical amount per charge, following a price change. */
  amount: number;
  latest_amount: number;
  /** annual_cost / 12, whatever the cadence. For income, what it brings in. */
  monthly_cost: number;
  annual_cost: number;
  last_date: string;
  /** Null once it looks stopped. Can be in the past when overdue. */
  next_date: string | null;
  /** 'stale' = missed two cycles; the forecast no longer expects it. */
  status: 'active' | 'stale';
  /** Late by more than a quarter of a cycle. Also true of most stale items. */
  is_overdue: boolean;
  /** The latest charge is more than 25% above the typical one. */
  is_unusual: boolean;
  is_seasonal: boolean;
  occurrences: number;
  price_change: { old_amount: number; new_amount: number; since: string } | null;
}

export interface RecurringDoc {
  /** Most expensive per year first, income mixed in. At most 100. */
  items: RecurringItem[];
  totals: {
    /** Outflows only. Includes stale items, as the web's figure does. */
    monthly_cost: number;
    annual_cost: number;
    monthly_income: number;
    subscriptions_annual_cost: number;
    /** The part of monthly_cost that comes from stale items. */
    stale_monthly_cost: number;
  };
  counts: {
    total: number;
    outflow: number;
    income: number;
    overdue: number;
    stale: number;
    price_changes: number;
  };
}

// ─── cashflow ────────────────────────────────────────────────────────

export interface ForecastEvent {
  date: string;
  label: string;
  amount: number;
  direction: 'in' | 'out';
  category: string | null;
}

export interface CalendarDay {
  date: string;
  inflow: number;
  outflow: number;
  net: number;
  /** Cash after this day's events. Events only: no everyday spending. */
  balance: number;
  events: {
    label: string;
    amount: number;
    direction: 'in' | 'out';
    /** 0..1, from how often it has been seen. */
    confidence: number;
  }[];
}

export interface CashFlowDoc {
  forecast: {
    /** 60. `series` has one more point, starting today. */
    days: number;
    starting_cash: number;
    ending_balance: number;
    total_in: number;
    total_out: number;
    net: number;
    /** Included in every day's outflow on top of the events. */
    everyday_spend_per_day: number;
    /** e.g. 'Median of last 3 complete months'. */
    everyday_spend_basis: string;
    /** Null when the balance never drops below starting_cash. */
    low_point: { date: string; balance: number; delta: number } | null;
    series: { date: string; balance: number; inflow: number; outflow: number }[];
    /** Every expected occurrence in the window, by date. */
    events: ForecastEvent[];
  };
  /**
   * The web's bill calendar, today to the end of next month. It lists every
   * payday but only the NEXT occurrence of each bill, so a monthly bill due
   * this month is missing from next month; forecast.events has them all.
   * Earlier days of this month aren't here: read those from the mirror.
   */
  calendar: {
    from: string;
    to: string;
    starting_cash: number;
    expected_in: number;
    expected_out: number;
    net: number;
    /** Only days with events, in order. */
    days: CalendarDay[];
  };
}

// ─── loans ───────────────────────────────────────────────────────────

export interface Loan {
  /** 'acct-12' or 'liab-3'. This is the Loan route's `loanId`. */
  id: string;
  /** accounts.id in the mirror; null for a loan entered by hand. */
  account_id: number | null;
  name: string;
  /** 'mortgage' | 'auto' | 'student' | 'personal' | 'home equity' | … */
  kind: string | null;
  /** What is still owed. Zero when the loan is overpaid. */
  balance: number;
  /** Above zero only when overpaid: the lender owes this back. */
  credit_balance?: number;
  rate: number | null;
  /** Principal and interest. Escrow, when split out, is on top. */
  payment: number | null;
  escrow_monthly: number | null;
  months_remaining: number | null;
  payoff_date: string | null;
  interest_remaining: number | null;
  /** The payment doesn't cover the interest; the three above are null. */
  never_pays_off: boolean;
  /** No rate or payment on file; the three above are null, curve is empty. */
  terms_missing: boolean;
  origination_date: string | null;
  maturity_date: string | null;
  ytd_principal_paid: number | null;
  ytd_interest_paid: number | null;
  /** The parts of a loan made of several, e.g. student loans. Often empty. */
  pieces: { label: string | null; balance: number; rate: number | null; payment: number | null }[];
  /** Today, one point a year, then the payoff month. */
  curve: DatedBalance[];
}

export interface PaymentStep {
  id: string;
  name: string;
  /** Null, like the date, when the payments never finish it. */
  months: number | null;
  date: string | null;
  frees_per_month: number;
  /** Part of frees_per_month that is tax and insurance, still owed after. */
  escrow_continues: number;
  total_after: number;
}

export interface PayoffPlan {
  /** Null when it is never paid off, like the two after it. */
  months: number | null;
  debt_free_date: string | null;
  total_interest: number | null;
  /** Against 'current'. Null when either of the two is never paid off. */
  interest_saved: number | null;
  months_saved: number | null;
  /** Months and date are null for a loan this plan never pays off. */
  payoff_order: { id: string; name: string; months: number | null; date: string | null }[];
  /**
   * Where freed-up and extra money goes, in turn. Empty for 'current' without
   * an extra payment. `to_date` is null when it goes there for good.
   */
  extra_goes_to: { name: string; rate: number; from_date: string; to_date: string | null }[];
  /** All loans in the plan together, yearly. Older laptops leave it out of scenarios. */
  curve?: DatedBalance[];
}

export interface PayoffPlanWithCurve extends PayoffPlan {
  curve: DatedBalance[];
}

export interface LoansDoc {
  /**
   * True when what-ifs saved on the Loans page (typed rates and payments, an
   * extra payment, loans left out) are part of every figure here.
   */
  uses_saved_overrides?: boolean;
  /** The saved extra payment, already in `plans`. Usually 0. */
  extra_per_month?: number;
  /** Loan ids left out of `plans` and `extra_payments`, not of `summary`. */
  excluded_from_plan?: string[];
  /** Largest balance first. */
  loans: Loan[];
  summary: {
    /** Loans with terms only; see `excluded`. No credit cards. */
    totals: {
      balance: number;
      /** Escrow included. */
      monthly_payment: number;
      monthly_principal_interest: number;
      monthly_escrow: number;
      weighted_rate: number;
      interest_remaining: number | null;
      debt_free_date: string | null;
      months_to_debt_free: number | null;
      loan_count: number;
      monthly_income: number | null;
      payments_share_of_income: number | null;
      never_pays_off: boolean;
    };
    next_payoff: PaymentStep | null;
    payment_steps: PaymentStep[];
    excluded: { id: string; name: string; reason: string }[];
  };
  /**
   * With `extra_per_month`, which only 'avalanche' and 'snowball' use. With
   * none, 'avalanche' and 'snowball' still differ from 'current':
   * they roll each finished loan's payment into the next one.
   */
  plans: Record<'current' | 'avalanche' | 'snowball', PayoffPlanWithCurve>;
  /**
   * Each of `plans` with $100, $250 and $500 more a month: 'avalanche' and
   * 'snowball' on top of the document's `extra_per_month`, 'current' on top of
   * nothing. 'current' puts it on the highest rate and does not roll finished
   * loans' payments over; older laptops leave it out.
   */
  extra_payments: {
    extra_per_month: number;
    current?: PayoffPlan;
    avalanche: PayoffPlan;
    snowball: PayoffPlan;
  }[];
  /** Cards with a balance, if only the minimum were paid. */
  cards_at_minimum: {
    account_id: number;
    name: string;
    balance: number;
    rate: number | null;
    minimum_payment: number | null;
    months_remaining: number | null;
    payoff_date: string | null;
    interest_remaining: number | null;
    never_pays_off: boolean;
  }[];
}

// ─── goals ───────────────────────────────────────────────────────────

export interface Goal {
  id: number;
  name: string;
  /** 'emergency', 'custom', …: only good for picking an icon. */
  goal_type: string;
  notes: string | null;
  current_amount: number;
  target_amount: number;
  remaining: number;
  /** 0..999, so cap it before drawing a bar. */
  progress_pct: number;
  reached: boolean;
  target_date: string | null;
  /** Null when reached, without a date, or due within a month. */
  required_per_month: number | null;
  /** From the last 90 days of balances; can be negative. */
  pace_per_month: number | null;
  projected_date: string | null;
  /** Null when there is no target date or no positive pace to judge by. */
  on_track: boolean | null;
  source_account_ids: number[];
}

export interface GoalsDoc {
  goals: Goal[];
  /** on_track and behind don't add up to total: some can't be judged. */
  counts: { total: number; reached: number; on_track: number; behind: number };
}

// ─── paychecks ───────────────────────────────────────────────────────

export interface Earner {
  key: string;
  name: string;
  payer: string;
  /** 'late' = a payday passed with no deposit; 'ended' = it stopped. */
  status: 'on_track' | 'late' | 'ended';
  /** The payday that was missed, when late. */
  expected_missed: string | null;
  cadence: Cadence;
  /** e.g. 'Every other Friday'. */
  schedule_label: string;
  typical_net: number;
  /** Averaged over the year. */
  monthly: number;
  /** What even the leanest month brings. */
  baseline_monthly: number;
  last_paid: string;
  last_amount: number;
  next_date: string | null;
  change: {
    direction: 'up' | 'down';
    pct: number;
    previous_per_check: number;
    since: string | null;
  } | null;
  /** Deposits from the same payer that aren't regular pay. */
  bonuses: { date: string; amount: number }[];
}

export interface PayMonth {
  /** 'YYYY-MM' */
  month: string;
  /** 'Jan 2027' */
  label: string;
  period: 'past' | 'current' | 'future';
  paycheck_count: number;
  expected_total: number;
  received_total: number;
  extra_checks: number;
  extra_amount: number;
  is_extra_month: boolean;
}

export interface PaychecksDoc {
  household: {
    earners: number;
    normalized_monthly: number;
    baseline_monthly: number;
    annual: number;
    extra_per_year: number;
    next_payday: { date: string; key: string; name: string; amount: number } | null;
  };
  /** Active first, then ended. Hidden earners are left out. */
  earners: Earner[];
  /** The next 90 days. `earner` is Earner.key. */
  upcoming: { date: string; earner: string; name: string; amount: number; is_extra: boolean }[];
  /** Newest first, at most 12. */
  recent: { date: string; earner: string; name: string; amount: number }[];
  /** Three back, this one, twelve ahead. */
  months: PayMonth[];
  /** Deposits that recur too loosely to plan around. */
  other_income: {
    payer: string;
    cadence: Cadence;
    typical_amount: number;
    monthly: number;
    last_date: string;
  }[];
}

// ─── retirement ──────────────────────────────────────────────────────

export interface RetirementDoc {
  /**
   * True until the Retirement page has saved its form on the laptop. Then this
   * is the untouched form: only current_assets and an auto-detected
   * contribution are the owner's, and the screen MUST say so. False: these are
   * the owner's own answers.
   */
  uses_default_inputs: boolean;
  /** When they were saved (UTC, no zone). Null with default inputs. */
  inputs_saved_at?: string | null;
  inputs: {
    current_age: number;
    retirement_age: number;
    return_rate: number;
    retirement_return_rate: number;
    desired_annual_income: number;
    annual_contribution: number;
    contribution_source: 'auto-detected' | 'user-provided';
    withdrawal_rate: number;
    inflation_rate: number;
  };
  /** All in today's dollars. */
  summary: {
    current_assets: number;
    /** On the day of retirement. */
    projected_balance: number;
    /** What it takes to retire. */
    effective_fi_number: number;
    /** projected_balance - effective_fi_number. */
    gap: number;
    /** The money lasts to the end of the series. */
    on_track: boolean;
    fi_hit_age: number | null;
    depleted_age: number | null;
    end_balance: number;
    sustainable_income: number;
    combined_sustainable_income: number;
    monthly_contribution_to_close_gap: number;
    max_sustainable_income: number | null;
    /** Null unless the saved form asks for a simulation. */
    success_probability: number | null;
  };
  /** One point a year to age 105. `band` is null, for the same reason. */
  series: {
    age: number;
    year: number;
    phase: 'now' | 'accumulating' | 'withdrawing';
    balance: number;
    band: { balance_p10: number; balance_p50: number; balance_p90: number } | null;
  }[];
  sensitivity: {
    return_rate: number;
    projected_balance: number;
    gap: number;
    sustainable_income: number;
  }[];
}

// ─── investments ─────────────────────────────────────────────────────

export interface TaxWatch {
  year: number;
  /** False once the Trading Tax page has saved the owner's own rates. */
  uses_default_rates: boolean;
  rates: { ordinary: number; long_term: number; state: number };
  /** Sales inside 401(k)s, IRAs and HSAs are left out: they aren't taxed. */
  excludes_tax_advantaged?: boolean;
  /** How many such accounts there are. */
  excluded_account_count?: number;
  /** This year's sales. Losses are negative. */
  realized: {
    st_gain: number;
    st_loss: number;
    st_net: number;
    lt_gain: number;
    lt_loss: number;
    lt_net: number;
    net_realized: number;
    /** Positive: losses the wash-sale rule took away. */
    wash_sale_disallowed: number;
    match_count: number;
  };
  /** Negative when a loss lowers other tax. */
  estimated_tax: number;
  /** Zero or negative. */
  loss_carryover: number;
  /** Sold at a loss: buying before `until` loses the deduction. */
  do_not_rebuy: {
    ticker: string;
    until: string;
    days_left: number;
    /** Positive. */
    loss: number;
    accounts: string[];
    /** Inferred from positions, before the broker reported the sale. */
    estimated: boolean;
  }[];
  /** Bought recently: selling at a loss before `ok_on` is a wash sale. */
  cannot_harvest_yet: {
    ticker: string;
    ok_on: string;
    /** The last purchase, which `ok_on` counts from. Null when `estimated`. */
    last_buy_date?: string | null;
    days_left: number;
    /** Positive. */
    unrealized_loss: number;
    accounts: string[];
    estimated: boolean;
  }[];
  /** At most 10. */
  harvest_candidates: {
    ticker: string;
    /** Positive. */
    unrealized_loss: number;
    estimated_tax_savings: number;
    term: 'ST' | 'LT';
    wash_sale_risk: boolean;
  }[];
  /** Gains that get the lower rate if held. Biggest saving first, at most 10. */
  becoming_long_term: {
    ticker: string;
    days_left: number;
    gain: number;
    tax_saved_by_waiting: number;
  }[];
  /** Only from mid-November. */
  year_end: {
    year: number;
    last_day_to_realize: string;
    rebuy_inside_year_if_sold_by: string;
    days_left: number;
  } | null;
  /** Accounts whose trades trail their positions: the lists may be behind. */
  data_lag: { account_name: string; trades_through: string | null; positions_as_of: string }[];
  /** Sales with no matching purchase, taxed as if they cost nothing. */
  unmatched_sells: number;
}

/** Gain over the holdings that have a cost basis, and only those. */
export interface MeasuredGain {
  value: number;
  cost_basis: number;
  gain: number;
  gain_pct: number;
  /** Fraction of the non-cash holdings, by value, that this covers. */
  holdings_share: number | null;
}

export interface InvestmentsDoc {
  totals: {
    value: number;
    cash: number;
    invested: number;
    cost_basis: number | null;
    /**
     * The web's figures: everything invested minus the known cost basis, so a
     * holding without one counts as all gain. Show `measured`, which agrees
     * with the Wealth tab.
     */
    gain: number | null;
    gain_pct: number | null;
    measured: MeasuredGain | null;
  };
  /** Largest first. */
  accounts: {
    account_id: number;
    name: string;
    institution: string | null;
    subtype: string | null;
    value: number;
    cash: number;
    cost_basis: number | null;
    /** The web's; see totals.gain. */
    gain: number | null;
    measured: MeasuredGain | null;
    share_pct: number;
    is_manual: boolean;
    balance_as_of: string | null;
  }[];
  /**
   * Total value, up to a year: weekly, then daily for the last 90 days.
   * Deposits and withdrawals are in it, so a rise is NOT a return. Starts
   * when the newest account was linked; may be empty.
   */
  value_history: { date: string; value: number }[];
  tax: TaxWatch;
}

// ─── research ────────────────────────────────────────────────────────

export interface ResearchDoc {
  /** The domain the alerts are for; null when none is set up. */
  active: string | null;
  domains: {
    domain: string;
    title: string | null;
    active: boolean;
    as_of: string | null;
    last_updated: string | null;
    /** Names covered. */
    count: number;
  }[];
  /** Before the cap on `alerts`. */
  counts: { total: number; held: number; high: number; med: number; low: number };
  /**
   * Worst first, at most 30. Conditions that hold today rather than dated
   * events, so there is no date. `message` can hold money and percentages:
   * render it with MaskedText.
   */
  alerts: {
    ticker: string | null;
    name: string | null;
    severity: 'high' | 'med' | 'low';
    type: string;
    held: boolean;
    message: string;
  }[];
}

// ─── bills ───────────────────────────────────────────────────────────

/**
 * 'not_seen': no payment has reached the laptop, which isn't proof that none
 * was made. 'unknown': the data can't answer. Neither may be shown as unpaid.
 */
export type BillStatus = 'paid' | 'minimum_met' | 'partial' | 'not_seen' | 'unknown';

export interface BillPayment {
  /** Which due date this is about; the mirrored bill may have moved on. */
  due_date: string;
  status: BillStatus;
  basis: 'transactions' | 'bank_reported' | 'nothing_owed' | null;
  paid_amount: number | null;
  paid_on: string | null;
}

export interface BillsDoc {
  /** By upcoming_bills.id ('12:credit_card'). Look up with billPayment(). */
  bills: Record<string, BillPayment>;
}

// ─── account_history ─────────────────────────────────────────────────

export interface AccountHistoryDoc {
  /** Up to 90 days, oldest first. Days the laptop was off are missing. */
  dates: string[];
  /** Open accounts. balances[i] is for dates[i]; null = not linked yet. */
  accounts: { account_id: number; balances: (number | null)[] }[];
}
