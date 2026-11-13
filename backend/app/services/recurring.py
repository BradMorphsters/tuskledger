"""The canonical recurring-transaction detector.

Before this module existed, analytics.py carried FIVE drifted copies of the
same per-merchant cadence heuristic (detect_recurring, the cash-flow-forecast
events loop, its two variable-spend baseline netting loops, the financial-pulse
bill-stress sum, and the calendar upcoming-events extractor). The copies
diverged in tolerance (25% vs 60% on income), mixed-sign handling, and
seasonality math — audit Passes 1-3 fixed the resulting bugs in place and
deferred THIS consolidation as the structural fix.

The pipeline (canonical semantics, taken from detect_recurring — the most
refined copy):

  group txns by merchant → skip < min_occurrences → skip mixed-sign merchants
  (refunds + purchases isn't a cadence) → median of ABSOLUTE amounts (income is
  stored negative; a signed median would zero out paychecks) → variance
  tolerance by side (outflows tight at 25%; income lumpy — overtime/PTO — at
  60%) → median day-interval into a FREQUENCY_BANDS bucket (income: a fitted pay
  calendar from pay_calendar, which also recognizes semi-monthly pay) →
  seasonality = 3..10 distinct active calendar months AND a real off-season
  gap in the cadence (a young ledger isn't evidence of seasonality).
  Same-day inflows from one payer are coalesced into one paycheck first.

Callers keep their own projection / enrichment / windowing on top; only the
DETECTION lives here, so the five callsites can never drift again.

Sign convention (Plaid): expenses are POSITIVE amounts, income NEGATIVE.
"""
from __future__ import annotations

from collections import defaultdict
from dataclasses import dataclass, field
from datetime import date
from datetime import timedelta
from typing import Callable, Iterable, Optional

from app.services.pay_calendar import EARLY_POST_TOLERANCE, PaySchedule, fit_schedule

# (name, lo_days, hi_days, occurrences_per_year) — the single source of truth
# for what counts as a recurring cadence. Moved from routers/analytics.py,
# which now re-exports it for backward compatibility.
FREQUENCY_BANDS = (
    ("weekly", 6, 8, 52),
    ("bi-weekly", 13, 16, 26),
    # "semi-monthly" (24/yr) has no interval band on purpose: its gaps (13-18
    # days) overlap bi-weekly, so it can only be told apart by WHICH days the
    # deposits land on. pay_calendar.fit_schedule does that for income.
    ("monthly", 27, 35, 12),
    ("quarterly", 85, 100, 4),
    ("annual", 350, 380, 1),
)

INCOME_TOLERANCE = 0.60
OUTFLOW_TOLERANCE = 0.25

# Price changes on recurring BILLS (a daycare rate cut, a subscription price
# bump). The long-run median keeps projecting the old price until the new one
# is a majority of the history — months of wrong forecasts. When the most
# recent RATE_CHANGE_MIN_RUN+ charges agree with each other (within
# RATE_RUN_TOLERANCE) and differ from the median by more than
# RATE_CHANGE_MIN_DELTA, the stream projects at the new amount instead.
# Outflows only: paychecks have their own model (services/pay_schedule).
RATE_CHANGE_MIN_RUN = 2
RATE_RUN_TOLERANCE = 0.01
RATE_CHANGE_MIN_DELTA = 0.02


# A bill whose price moved by MORE than the outflow tolerance (a weekly bill going
# from $500 to $300) fails the whole-history variance check and used to
# vanish from the forecast entirely. Fall back to the longest trailing stretch
# of charges that is itself steady, provided it has at least this many charges.
STABLE_SUFFIX_MIN = 4
# ...and only when that stretch is a real CADENCE: at least this share of its
# gaps must fall inside the frequency band. Without it, similar-sized but
# irregular purchases (gas fill-ups a few days to a few months apart) pass as a bill.
STABLE_SUFFIX_CADENCE_SHARE = 0.75


def stable_suffix_len(abs_amounts: list[float], tolerance: float) -> int:
    """Length of the longest trailing run of `abs_amounts` (date-ordered)
    whose values all sit within `tolerance` of that run's own median."""
    best = 0
    for k in range(1, len(abs_amounts) + 1):
        tail = abs_amounts[-k:]
        med = sorted(tail)[len(tail) // 2]
        if med > 0 and all(abs(a - med) / med < tolerance for a in tail):
            best = k
    return best


def current_amount(abs_amounts: list[float], median_amount: float) -> Optional[float]:
    """The new steady amount if the trailing run of charges shows a price
    change, else None. `abs_amounts` must be date-ordered."""
    if not abs_amounts or median_amount <= 0:
        return None
    last = abs_amounts[-1]
    run = 0
    for a in reversed(abs_amounts):
        if abs(a - last) <= RATE_RUN_TOLERANCE * last:
            run += 1
        else:
            break
    if run < RATE_CHANGE_MIN_RUN or run == len(abs_amounts):
        return None
    if abs(last - median_amount) / median_amount <= RATE_CHANGE_MIN_DELTA:
        return None
    return round(sum(abs_amounts[-run:]) / run, 2)


def classify_frequency(median_interval: float) -> Optional[tuple[str, int]]:
    """(band_name, per_year_multiplier) for a median day-gap, or None."""
    for name, lo, hi, mult in FREQUENCY_BANDS:
        if lo <= median_interval <= hi:
            return name, mult
    return None


@dataclass
class RecurringStream:
    """One merchant's detected recurring pattern. txns are date-sorted."""

    merchant: str
    txns: list = field(repr=False)
    is_income: bool = False
    median_amount: float = 0.0     # ABSOLUTE dollars
    median_interval: int = 0       # days
    frequency: str = ""            # FREQUENCY_BANDS name
    per_year: int = 0
    active_months: tuple[int, ...] = ()   # sorted distinct calendar months
    is_seasonal: bool = False
    # Income only: one (date, total) per payday. A split direct deposit
    # (part to checking, part to savings — or two accounts) is ONE paycheck.
    occurrences: list = field(default_factory=list, repr=False)
    # Income only: the fitted pay calendar (bi-weekly Fridays, the 15th & last day,
    # ...) when one explains the history; None → plain interval stepping.
    schedule: Optional[PaySchedule] = None
    schedule_fit: float = 0.0
    # Income only: same-payer deposits set aside as bonuses/one-offs
    # ((date, amount) pairs) — excluded from the amount and the cadence.
    extras: list = field(default_factory=list, repr=False)
    # Outflows only: the long-run median before a detected price change
    # (median_amount then holds the NEW amount); None when there was none.
    previous_amount: Optional[float] = None

    @property
    def annual_multiplier(self) -> int:
        """Occurrences per year, honoring seasonality: a monthly-cadence
        merchant active only Apr-Oct bills len(active_months) times, not 12."""
        if self.is_seasonal and self.per_year == 12:
            return len(self.active_months)
        return self.per_year

    @property
    def monthly_rate(self) -> float:
        """Steady-state dollars per month (annualized / 12)."""
        return self.median_amount * self.annual_multiplier / 12.0

    @property
    def last_date(self) -> date:
        return self.txns[-1].date

    def next_dates(self, start: date, end: date) -> list[date]:
        """Projected occurrence dates in [start, end].

        Streams with a fitted pay calendar use it (business-day and holiday
        adjusted, so semi-monthly pay stays on its days and bi-weekly pay
        picks up its third-paycheck months). Everything else keeps the
        historical "last date + median interval" stepping. `start` doubles
        as "today" for the staleness check.
        """
        # A stream that has missed two full cycles (plus a week of grace)
        # has stopped: a cancelled subscription, an old job, or a fragment of
        # a payer whose bank memo changed. Projecting it forward would invent
        # money. Seasonal streams are exempt: their silence is the off-season.
        cycle = max(int(self.median_interval), 1)
        if not self.is_seasonal and (start - self.last_date).days > 2 * cycle + 7:
            return []
        if self.schedule is not None:
            # A deposit can post a day or two before its payday; don't
            # re-project the payday it already covered.
            start = max(start, self.last_date + timedelta(days=EARLY_POST_TOLERANCE + 1))
            days = self.schedule.paydays(start, end)
            if self.is_seasonal:
                days = [d for d in days if d.month in self.active_months]
            return days
        step = max(int(self.median_interval), 1)
        out: list[date] = []
        d = self.last_date + timedelta(days=step)
        while d <= end:
            if d >= start:
                out.append(d)
            d += timedelta(days=step)
        return out


def _default_key(t) -> str:
    return (t.merchant_name or t.name or "Unknown").strip()


def detect_streams(
    txns: Iterable,
    *,
    merchant_key: Optional[Callable] = None,
    min_occurrences: int = 2,
    income_tolerance: float = INCOME_TOLERANCE,
    outflow_tolerance: float = OUTFLOW_TOLERANCE,
) -> list[RecurringStream]:
    """Detect recurring streams over a pre-filtered transaction window.

    The caller owns the query (date window, is_transfer exclusion, any
    amount-sign pre-filter) and the grouping key — detect_recurring groups by
    normalize_merchant so 'WF HOME MTG TYPE:...' and 'Wf Home Mtg Pay Id:...'
    collapse, while the forecast paths group by raw name (parity with their
    pre-consolidation behavior; flipping them to normalized grouping changes
    forecast numbers and needs its own approval).
    """
    key_fn = merchant_key or _default_key
    by_merchant: dict[str, list] = defaultdict(list)
    for t in txns:
        by_merchant[key_fn(t)].append(t)

    streams: list[RecurringStream] = []
    for merchant, lst in by_merchant.items():
        if len(lst) < min_occurrences:
            continue
        sorted_txns = sorted(lst, key=lambda x: x.date)
        amounts = [t.amount for t in sorted_txns]

        # Mixed-sign merchant (refunds + purchases) — not a cadence. This also
        # protects the income side: a mixed merchant whose magnitudes happen to
        # cluster used to slip through one baseline loop as phantom income.
        if any(a > 0 for a in amounts) and any(a < 0 for a in amounts):
            continue

        is_income = amounts[0] < 0
        if is_income:
            # Coalesce same-day inflows: a paycheck split across accounts (or
            # a small same-day side deposit) arrives as 2+ rows with very
            # different amounts, which failed the tolerance check below and
            # hid the paycheck from every consumer. One payday = one amount.
            per_day: dict = defaultdict(float)
            for t in sorted_txns:
                per_day[t.date] += abs(t.amount)
            occurrences = sorted(per_day.items())
            if len(occurrences) < min_occurrences:
                continue
            abs_amounts = [a for _, a in occurrences]
            dates_ = [d for d, _ in occurrences]
        else:
            occurrences = []
            abs_amounts = [abs(a) for a in amounts]
            dates_ = [t.date for t in sorted_txns]
        median_amount = sorted(abs_amounts)[len(abs_amounts) // 2]
        if median_amount <= 0:
            continue

        tolerance = income_tolerance if is_income else outflow_tolerance
        extras: list = []
        if is_income:
            # A bonus, commission or back-pay deposit from the same payer is
            # an outlier, not a reason to throw the whole paycheck away. Set
            # aside up to 20% of paydays as "extras" (kept on the stream so
            # the UI can show them) when the rest is a clean cadence.
            regular = [o for o in occurrences if abs(o[1] - median_amount) / median_amount < tolerance]
            outliers = [o for o in occurrences if abs(o[1] - median_amount) / median_amount >= tolerance]
            if outliers and len(outliers) <= 0.2 * len(occurrences) and len(regular) >= 3:
                extras = outliers
                occurrences = regular
                abs_amounts = [a for _, a in occurrences]
                dates_ = [d for d, _ in occurrences]
                median_amount = sorted(abs_amounts)[len(abs_amounts) // 2]
        from_suffix = False
        if not all(abs(a - median_amount) / median_amount < tolerance for a in abs_amounts):
            if is_income:
                continue
            k = stable_suffix_len(abs_amounts, tolerance)
            if k < STABLE_SUFFIX_MIN:
                continue
            sorted_txns = sorted_txns[-k:]
            abs_amounts = abs_amounts[-k:]
            dates_ = dates_[-k:]
            median_amount = sorted(abs_amounts)[len(abs_amounts) // 2]
            from_suffix = True

        previous_amount = None
        if not is_income:
            new_amount = current_amount(abs_amounts, median_amount)
            if new_amount is not None:
                previous_amount, median_amount = median_amount, new_amount

        intervals = [(dates_[i + 1] - dates_[i]).days for i in range(len(dates_) - 1)]
        if not intervals:
            continue
        # Median (not mean): a seasonal merchant's off-season gap is one huge
        # interval that would drag a mean out of every band.
        sorted_intervals = sorted(intervals)
        median_interval = sorted_intervals[len(sorted_intervals) // 2]

        schedule, schedule_fit = None, 0.0
        if is_income:
            fitted = fit_schedule(dates_)
            if fitted is not None:
                schedule, schedule_fit = fitted
        if schedule is not None:
            frequency, per_year = schedule.frequency, schedule.per_year
        else:
            classification = classify_frequency(median_interval)
            if not classification:
                continue
            frequency, per_year = classification
            if from_suffix:
                lo, hi = next((b[1], b[2]) for b in FREQUENCY_BANDS if b[0] == frequency)
                in_band = sum(1 for i in intervals if lo <= i <= hi)
                if in_band < STABLE_SUFFIX_CADENCE_SHARE * len(intervals):
                    continue

        active_months = tuple(sorted({d.month for d in dates_}))
        # Seasonal needs EVIDENCE of an off-season: an actual gap in the
        # cadence. Counting distinct months alone made every stream in a
        # ledger younger than 11 months "seasonal" (Jan-Sep history → active
        # months 1-9), which silently dropped mortgage/paycheck events from
        # Oct-Dec forecasts and cut their monthly rate by months/12.
        off_season_gap = max(intervals) > max(2.5 * median_interval, 45)
        is_seasonal = 3 <= len(active_months) <= 10 and off_season_gap

        streams.append(RecurringStream(
            merchant=merchant,
            txns=sorted_txns,
            is_income=is_income,
            median_amount=median_amount,
            median_interval=int(median_interval),
            frequency=frequency,
            per_year=per_year,
            active_months=active_months,
            is_seasonal=is_seasonal,
            occurrences=occurrences,
            schedule=schedule,
            schedule_fit=schedule_fit,
            extras=extras,
            previous_amount=previous_amount,
        ))
    return streams
