"""Two years of history for the demo household, built so it all reconciles.

seed_demo.py describes who the household is (accounts, loans, rules, goals).
This module works out what happened to them, day by day:

  * share prices follow a made-up path that passes through fixed points, so
    a trade's price, a position's value and the balance chart agree
  * every bank and card balance is an opening balance plus its transactions
  * cards are paid off by autopay for exactly the last statement
  * loans step down on their own payment dates
  * the net-worth history adds up the balances above, one row a day

Everything is invented. Real companies appear only as merchant names and
tickers; the prices are not market data. Random choices are seeded per month
(or per day, for prices), so re-seeding tomorrow keeps last month as it was.
"""
from __future__ import annotations

import calendar
import math
import random
from collections import defaultdict
from dataclasses import dataclass, field
from datetime import date, timedelta
from typing import Optional

from app.services.pay_calendar import (
    BIWEEKLY, LAST_DAY, SEMIMONTHLY, PaySchedule, is_business_day,
    next_business_day,
)

SEED = 20260425
MONTHS = 25               # the current month plus two full years before it


def rng_for(*key) -> random.Random:
    return random.Random("-".join(str(k) for k in (SEED, *key)))


def shift_month(y: int, m: int, delta: int) -> tuple[int, int]:
    i = y * 12 + (m - 1) + delta
    return i // 12, i % 12 + 1


def day_of(y: int, m: int, day: int) -> date:
    return date(y, m, min(day, calendar.monthrange(y, m)[1]))


# ─── Share prices ────────────────────────────────────────────────────────

# (months ago, price). The path wanders between these points and hits each.
PRICE_PINS = {
    "VOO":   [(26, 392.0), (20, 418.0), (16, 401.0), (11, 436.0), (8, 428.0), (4, 471.0), (2, 463.0), (0, 487.5)],
    "VBTLX": [(26, 9.52), (14, 9.71), (0, 9.85)],
    "AAPL":  [(26, 168.0), (18, 186.0), (12, 204.0), (7, 191.0), (3, 226.0), (0, 238.4)],
    "MSFT":  [(26, 372.0), (14, 405.0), (6, 431.0), (3, 391.0), (2, 388.0), (1, 402.0), (0, 418.6)],
    "NVDA":  [(26, 88.0), (15, 118.0), (4, 152.0), (2, 139.0), (0, 134.6)],
    "F":     [(26, 11.9), (20, 12.7), (14, 10.2), (0, 11.6)],
}
# Index funds that track (nearly) the same shares as VOO: price as a ratio.
TRACKS_VOO = {"FXAIX": 185.50 / 487.50, "FZROX": 21.80 / 487.50}
# Daily moves: how much each follows the market, and how much is its own.
MARKET_BETA = {"VOO": 1.0, "VBTLX": 0.06, "AAPL": 1.1, "MSFT": 1.0, "NVDA": 1.7, "F": 1.1}
OWN_VOL = {"VOO": 0.0, "VBTLX": 0.0022, "AAPL": 0.009, "MSFT": 0.008, "NVDA": 0.018, "F": 0.012}
MARKET_VOL = 0.0085


class Prices:
    def __init__(self, today: date):
        self.today = today
        first = today - timedelta(days=31 * 27)
        days = [first + timedelta(days=i) for i in range((today - first).days + 1)]
        self._path = {t: self._build(t, pins, days) for t, pins in PRICE_PINS.items()}

    def _build(self, ticker: str, pins: list[tuple[int, float]], days: list[date]) -> dict[date, float]:
        walk, level = {}, 0.0
        for d in days:
            if is_business_day(d):
                level += (rng_for("market", d).gauss(0, MARKET_VOL) * MARKET_BETA[ticker]
                          + rng_for(ticker, d).gauss(0, 1) * OWN_VOL[ticker])
            walk[d] = level
        points = [(self.today - timedelta(days=round(n * 30.44)), math.log(p)) for n, p in pins]
        out = {}
        for (d0, p0), (d1, p1) in zip(points, points[1:]):
            span = (d1 - d0).days
            for i in range(span + 1):
                d = d0 + timedelta(days=i)
                f = i / span
                noise = walk[d] - (walk[d0] + (walk[d1] - walk[d0]) * f)
                out[d] = math.exp(p0 + (p1 - p0) * f + noise)
        # Markets are shut at weekends and holidays: carry the last close.
        last = None
        for d in sorted(out):
            if last is not None and not is_business_day(d) and d != self.today:
                out[d] = last
            last = out[d]
        return out

    def on(self, ticker: str, d: date) -> float:
        if ticker == "CASH":
            return 1.0
        if ticker in TRACKS_VOO:
            return round(self.on("VOO", d) * TRACKS_VOO[ticker], 2)
        return round(self._path[ticker][d], 2)


# ─── What the household buys ─────────────────────────────────────────────

@dataclass
class Bill:
    day: int
    name: str
    merchant: str
    amount: float
    category: str
    account: str
    before: Optional[float] = None      # price until `changed` months ago
    changed: int = 0
    months: Optional[tuple] = None      # only these calendar months
    business: bool = False


BILLS = [
    Bill(4,  "BRIGHT OAKS PRESCHOOL", "Bright Oaks Preschool", 1480.00, "Childcare", "wf_checking", 1395.00, 4),
    Bill(6,  "YMCA AFTER SCHOOL", "YMCA", 118.00, "Childcare", "chase_cc", 109.00, 11),
    Bill(9,  "NORTHWESTERN MUTUAL INS", "Northwestern Mutual", 86.40, "Bills & Utilities", "wf_checking"),
    Bill(5,  "APPLE.COM/MUSIC", "Apple Music", 10.99, "Subscriptions", "apple_card"),
    Bill(8,  "YOUTUBE TV", "YouTube TV", 82.99, "Subscriptions", "chase_cc", 72.99, 12),
    Bill(10, "ADOBE *CREATIVE CLOUD", "Adobe Creative Cloud", 59.99, "Subscriptions", "chase_cc", 54.99, 17, business=True),
    Bill(11, "DIGITALOCEAN.COM", "DigitalOcean", 24.00, "Services", "chase_cc", business=True),
    Bill(12, "COMCAST CABLE COMM", "Comcast Internet", 89.99, "Bills & Utilities", "wf_checking", 79.99, 9),
    Bill(14, "INTUIT *QBOOKS ONLINE", "QuickBooks", 35.00, "Services", "chase_cc", 30.00, 7, business=True),
    Bill(15, "VZWRLSS*APOCC VISB", "Verizon Wireless", 128.40, "Bills & Utilities", "wf_checking", 121.15, 14),
    Bill(18, "NETFLIX.COM", "Netflix", 17.99, "Subscriptions", "chase_cc", 15.49, 11),
    Bill(20, "SPOTIFY USA", "Spotify", 12.99, "Subscriptions", "chase_cc", 11.99, 6),
    Bill(22, "TRUGREEN LP", "TruGreen", 64.95, "Home", "wf_checking", 59.95, 9, months=(4, 5, 6, 7, 8, 9, 10)),
    Bill(25, "PLANET FIT CLUB FEES", "Planet Fitness", 24.99, "Personal Care", "chase_cc"),
    Bill(27, "DISNEY PLUS", "Disney Plus", 15.99, "Subscriptions", "chase_cc", 13.99, 14),
]

# Heat in a Michigan winter, air conditioning in July.
ENERGY = {1: 268, 2: 251, 3: 204, 4: 148, 5: 112, 6: 134, 7: 171, 8: 166, 9: 124, 10: 119, 11: 171, 12: 232}

# (statement text, merchant, low, high, category, account, visits low-high, weekday weights Mon..Sun)
WEEKEND = (1, 1, 1, 1, 2, 5, 4)
WORKDAY = (4, 4, 4, 4, 4, 1, 1)
EVENING = (1, 1, 2, 2, 5, 6, 3)
ANY_DAY = (1, 1, 1, 1, 1, 1, 1)
OUTINGS = [
    ("COSTCO WHSE #0744", "Costco", 96, 238, "Groceries", "chase_cc", (2, 4), WEEKEND),
    ("MEIJER STORE #052", "Meijer", 46, 152, "Groceries", "chase_cc", (4, 7), WEEKEND),
    ("WHOLEFDS KZO #10733", "Whole Foods", 28, 84, "Groceries", "chase_cc", (1, 3), ANY_DAY),
    ("STARBUCKS STORE 02871", "Starbucks", 4.65, 11.40, "Food & Dining", "chase_cc", (6, 11), WORKDAY),
    ("AMAZON MKTPL", "Amazon", 11, 68, "Shopping", "apple_card", (6, 10), ANY_DAY),
    ("TARGET 00014928", "Target", 28, 124, "Shopping", "chase_cc", (2, 4), WEEKEND),
    ("CVS/PHARMACY #08214", "CVS", 8, 42, "Health & Medical", "chase_cc", (1, 2), ANY_DAY),
    ("UBER *TRIP", "Uber", 11, 34, "Transportation", "apple_card", (0, 3), EVENING),
]
GAS = [("SHELL OIL 57444", "Shell"), ("MARATHON PETRO", "Marathon"), ("BP#8831206", "BP"), ("SPEEDWAY 08712", "Speedway")]
RESTAURANTS = [
    ("CHIPOTLE 2845", "Chipotle", 24, 41), ("PANERA BREAD #601", "Panera Bread", 18, 34),
    ("OLIVE GARDEN 0021", "Olive Garden", 48, 82), ("BWW #0418", "Buffalo Wild Wings", 34, 66),
    ("TST* LOCAL CANTINA", "Local Cantina", 42, 88), ("TEXAS ROADHOUSE #2290", "Texas Roadhouse", 52, 94),
    ("DOORDASH*ORDER", "DoorDash", 26, 58), ("FIVE GUYS MI 1123", "Five Guys", 28, 46),
    ("TST* SUSHI SASA", "Sushi Sasa", 58, 112),
]
SOMETIMES = [      # (chance in a month, ...)
    (0.75, "THE HOME DEPOT #2762", "Home Depot", 28, 310, "Home", "chase_cc"),
    (0.40, "AMC 0644 KALAMAZOO", "AMC Theatres", 28, 52, "Entertainment", "chase_cc"),
    (0.25, "TOPGOLF GRAND RAPIDS", "Topgolf", 48, 104, "Entertainment", "chase_cc"),
    (0.30, "STEAMGAMES.COM", "Steam", 15, 60, "Entertainment", "chase_cc"),
    (0.35, "BRONSON FAMILY MEDICINE", "Bronson Family Medicine", 30, 45, "Health & Medical", "wf_checking"),
    (0.60, "OLD NAVY US 4471", "Old Navy", 38, 142, "Clothing", "chase_cc"),
    (0.30, "GREAT CLIPS 1184", "Great Clips", 22, 46, "Personal Care", "chase_cc"),
]
# Things that come round every year: (month, day, ...).
YEARLY = [
    (1, 22,  "MI SOS VEHICLE REG", "Michigan Secretary of State", 168.00, "Government & Taxes", "wf_checking"),
    (2, 13,  "TST* RUSTICA", "Rustica", 128.60, "Restaurants", "chase_cc"),
    (3, 9,   "TURBOTAX ONLINE", "TurboTax", 129.00, "Services", "chase_cc"),
    (2, 19,  "BOYNE MOUNTAIN RESORT", "Boyne Mountain Resort", 684.00, "Travel", "chase_cc"),
    (4, 8,   "STATE FARM INSURANCE", "State Farm", 742.00, "Bills & Utilities", "wf_checking"),
    (4, 20,  "DISCOUNT TIRE MIK 04", "Discount Tire", 88.00, "Auto & Transport", "chase_cc"),
    (5, 9,   "SQ *RIVER ST FLOWERS", "River Street Flowers", 74.50, "Gifts & Donations", "chase_cc"),
    (5, 16,  "LOWES #01122", "Lowe's", 236.40, "Home", "chase_cc"),
    (6, 6,   "DELTA AIR 0062341", "Delta Air Lines", 1184.80, "Travel", "chase_cc"),
    (6, 9,   "AIRBNB HMQ4X2", "Airbnb", 1342.00, "Travel", "chase_cc"),
    (7, 15,  "BUDGET RENT-A-CAR", "Budget Car Rental", 318.45, "Travel", "chase_cc"),
    (7, 17,  "TST* THE FISH HOUSE", "The Fish House", 126.20, "Restaurants", "chase_cc"),
    (8, 8,   "PORTAGE FAMILY DENTAL", "Portage Family Dental", 246.00, "Health & Medical", "chase_cc"),
    (8, 19,  "KOHL'S #0277", "Kohl's", 184.30, "Clothing", "chase_cc"),
    (10, 17, "GREAT WOLF LODGE", "Great Wolf Lodge", 538.20, "Travel", "chase_cc"),
    (9, 18,  "HYUNDAI SERVICE", "Hyundai Service", 312.75, "Auto & Transport", "chase_cc"),
    (10, 8,  "STATE FARM INSURANCE", "State Farm", 768.00, "Bills & Utilities", "wf_checking"),
    (11, 28, "BEST BUY 00004184", "Best Buy", 279.99, "Electronics", "chase_cc"),
    (11, 29, "TARGET 00014928", "Target", 142.18, "Gifts & Donations", "chase_cc"),
    (12, 6,  "ETSY.COM", "Etsy", 68.50, "Gifts & Donations", "chase_cc"),
    (12, 11, "MACYS KALAMAZOO", "Macy's", 146.25, "Gifts & Donations", "chase_cc"),
    (12, 15, "AMAZON MKTPL", "Amazon", 188.40, "Gifts & Donations", "apple_card"),
    (12, 19, "COMMUNITY FOOD BANK", "Community Food Bank", 150.00, "Gifts & Donations", "wf_checking"),
]


@dataclass
class Txn:
    account: str
    date: date
    name: str
    merchant: str
    amount: float                 # positive = money out, as Plaid reports it
    category: str
    transfer: bool = False
    refund: bool = False
    business: bool = False
    pending: bool = False
    notes: Optional[str] = None


@dataclass
class Trade:
    account: str
    date: date
    kind: str                     # buy | sell | dividend | deposit
    ticker: str
    quantity: float
    price: float
    name: str


@dataclass
class LoanTerms:
    balance: float                # owed today
    rate: float
    payment: float                # principal and interest
    day: int                      # payment day of the month


@dataclass
class Position:
    quantity: float = 0.0
    cost: float = 0.0


@dataclass
class History:
    start: date
    today: date
    prices: Prices
    transactions: list[Txn] = field(default_factory=list)
    trades: list[Trade] = field(default_factory=list)
    opening: dict = field(default_factory=dict)
    statements: dict = field(default_factory=dict)       # card -> last statement
    loans: dict = field(default_factory=dict)            # key -> [LoanTerms]
    positions: dict = field(default_factory=dict)        # account -> {ticker: Position}, today
    contributions: dict = field(default_factory=dict)    # account -> [(date, ticker, shares, dollars)]
    balances: dict = field(default_factory=dict)         # key -> {date: balance}

    @property
    def days(self) -> list[date]:
        return [self.start + timedelta(days=i) for i in range((self.today - self.start).days + 1)]


CARDS = ("chase_cc", "apple_card")
OPENING = {
    "wf_checking": 8240.18, "wf_savings": 11650.00,
    "chase_cc": 1986.44, "apple_card": 388.12,
}


# ─── Building it ─────────────────────────────────────────────────────────

def build_history(today: date, *, loans: dict[str, list[LoanTerms]], loan_payments: list[tuple],
                  home_value: float, closed_savings: tuple[date, float]) -> History:
    """`loan_payments` is (day, statement text, merchant, amount, is_transfer)."""
    first_y, first_m = shift_month(today.year, today.month, -(MONTHS - 1))
    h = History(start=date(first_y, first_m, 1), today=today, prices=Prices(today))
    h.opening = dict(OPENING)
    h.loans = loans
    months = [shift_month(first_y, first_m, i) for i in range(MONTHS)]

    for i, (y, m) in enumerate(months):
        _income(h, y, m)
        _fixed_costs(h, y, m, MONTHS - 1 - i, loan_payments)
        _everyday(h, y, m)
    _one_offs(h, months)
    _closed_savings(h, *closed_savings)
    h.transactions = [t for t in h.transactions if h.start <= t.date <= today]
    for y, m in months:                    # needs everything above in place
        _card_payments(h, y, m)
        _savings_moves(h, y, m)
    h.transactions.sort(key=lambda t: (t.date, t.account, t.name))

    _brokerage(h, months)
    _retirement_accounts(h, months)
    h.trades.sort(key=lambda t: t.date)
    _daily_balances(h, home_value, closed_savings)
    return h


def _add(h: History, account: str, d: date, name: str, merchant: str, amount: float, category: str, **kw) -> None:
    h.transactions.append(Txn(account, d, name, merchant, round(amount, 2), category, **kw))


def _income(h: History, y: int, m: int) -> None:
    # The two common US pay rhythms, so the Paychecks page has both to show:
    #   Alex: every other Friday (26 a year, so two months get a third
    #         check), split deposit: most to checking, a slice to savings.
    #   Partner: the 15th and the last day of the month (24 a year).
    # A payday on a weekend or bank holiday moves to the business day before.
    r = rng_for("income", y, m)
    first, last = date(y, m, 1), day_of(y, m, 31)
    raises = (h.today.year - y) + (0 if m >= 3 else 1)     # both get a raise each March
    alex = 2874.00 / 1.034 ** raises
    partner = 1926.40 / 1.028 ** raises
    for d in PaySchedule(BIWEEKLY, anchor=date(2025, 1, 10)).paydays(first, last):
        _add(h, "wf_checking", d, "ACME CORP DIRECT DEP", "Acme Corp", -alex * r.uniform(0.997, 1.003), "Income")
        _add(h, "wf_savings", d, "ACME CORP DIRECT DEP", "Acme Corp", -300.00, "Income")
    for d in PaySchedule(SEMIMONTHLY, days=(15, LAST_DAY)).paydays(first, last):
        _add(h, "wf_checking", d, "BRIGHTLINE HEALTH PAYROLL", "Brightline Health Inc",
             -partner * r.uniform(0.997, 1.003), "Income")
    if m % 2 == 0:                          # Alex freelances on the side
        _add(h, "wf_checking", next_business_day(day_of(y, m, 18)), "WIRE IN CARTER CONSULTING LLC",
             "Carter Consulting", -r.choice([1200, 1450, 1600, 1850, 2100]), "Income", business=True)
    if m == 3:
        _add(h, "wf_checking", next_business_day(day_of(y, m, 24)), "IRS TREAS 310 TAX REF",
             "IRS Tax Refund", -r.uniform(1380, 2240), "Income")


def _fixed_costs(h: History, y: int, m: int, months_ago: int, loan_payments: list[tuple]) -> None:
    r = rng_for("fixed", y, m)
    for day, name, merchant, amount, transfer in loan_payments:
        _add(h, "wf_checking", day_of(y, m, day), name, merchant, amount, "Loan Payments", transfer=transfer)
    for b in BILLS:
        if b.months is None or m in b.months:
            amount = b.before if b.before and months_ago > b.changed else b.amount
            _add(h, b.account, day_of(y, m, b.day), b.name, b.merchant, amount, b.category, business=b.business)
    _add(h, "wf_checking", day_of(y, m, 16), "CONSUMERS ENERGY CO", "Consumers Energy",
         ENERGY[m] * r.uniform(0.93, 1.07), "Bills & Utilities")
    if m % 3 == 2:
        _add(h, "wf_checking", day_of(y, m, 19), "CITY WATER AND SEWER", "City Water & Sewer",
             r.uniform(118, 152), "Bills & Utilities")
    if m % 2 == 1:
        _add(h, "chase_cc", day_of(y, m, r.randint(5, 12)), "CHEWY.COM", "Chewy", r.uniform(54, 82), "Pets")
    # Money to a relative's account the app can't see: a per-payee transfer
    # rule marks it as a transfer, not spending.
    _add(h, "wf_checking", day_of(y, m, 3), "ZELLE TO SAM CARTER", "Zelle to Sam Carter", 150.00, "Transfer", transfer=True)
    # Investing on autopilot.
    _add(h, "wf_checking", day_of(y, m, 16), "ROBINHOOD DEPOSIT", "Robinhood", BROKERAGE_DEPOSIT, "Transfer", transfer=True)
    _add(h, "wf_checking", day_of(y, m, 17), "FID BKG SVC LLC MONEYLINE", "Fidelity", ROTH_DEPOSIT, "Transfer", transfer=True)
    _move_to_savings(h, day_of(y, m, 25), 400.00)


def _everyday(h: History, y: int, m: int) -> None:
    r = rng_for("everyday", y, m)
    n_days = calendar.monthrange(y, m)[1]
    # Prices creep up about 3% a year.
    drift = 1.03 ** (-((h.today.year - y) * 12 + h.today.month - m) / 12)

    def pick_day(weights) -> date:
        days = [date(y, m, d) for d in range(1, n_days + 1)]
        return r.choices(days, [weights[d.weekday()] for d in days])[0]

    def spend(name, merchant, lo, hi, category, account, weights):
        # Most visits are near the low end, a few are big.
        amount = (lo + (hi - lo) * r.betavariate(2, 3)) * drift
        _add(h, account, pick_day(weights), name, merchant, amount, category)

    for name, merchant, lo, hi, category, account, (few, many), weights in OUTINGS:
        for _ in range(r.randint(few, many)):
            spend(name, merchant, lo, hi, category, account, weights)
    for _ in range(r.randint(8, 12)):
        name, merchant, lo, hi = r.choice(RESTAURANTS)
        spend(name, merchant, lo, hi, "Restaurants", "chase_cc", EVENING)
    # Two cars, filled up about once a week between them.
    day = r.randint(1, 6)
    while day <= n_days:
        name, merchant = r.choice(GAS)
        _add(h, "chase_cc", date(y, m, day), name, merchant, r.uniform(33, 56) * drift, "Gas & Fuel")
        day += r.randint(6, 9)
    for chance, name, merchant, lo, hi, category, account in SOMETIMES:
        if r.random() < chance:
            spend(name, merchant, lo, hi, category, account, WEEKEND)
    for month, day, name, merchant, amount, category, account in YEARLY:
        if month == m:
            _add(h, account, day_of(y, m, day), name, merchant, amount * drift, category)


def _one_offs(h: History, months: list) -> None:
    ago = lambda n: h.today - timedelta(days=n)  # noqa: E731

    # Last winter's surprise: the furnace died and savings covered it.
    y, m = months[-14]
    d = next_business_day(date(y, m, 12))
    _add(h, "wf_checking", d, "PREMIER HEATING & COOLING", "Premier Heating & Cooling", 5840.00, "Home",
         notes="New furnace, 10-year parts warranty")
    _move_to_checking(h, d, 5800.00)

    # Returns, flagged as refunds so they net against spending.
    _add(h, "chase_cc", ago(41), "REI #108 KENTWOOD", "REI", 189.90, "Shopping")
    _add(h, "chase_cc", ago(33), "REI #108 RETURN", "REI", -89.95, "Shopping", refund=True)
    _add(h, "apple_card", ago(17), "AMAZON MKTPL REFUND", "Amazon", -34.50, "Shopping", refund=True)
    _add(h, "chase_cc", ago(9), "TARGET 00014928 RETURN", "Target", -28.99, "Shopping", refund=True)

    # Shapes the Insights cards look for: a store never visited before, and
    # one visit far bigger than usual.
    _add(h, "chase_cc", ago(4), "PATAGONIA #4521", "Patagonia", 187.43, "Clothing")
    _add(h, "chase_cc", ago(6), "COSTCO WHSE #0744", "Costco", 412.40, "Groceries",
         notes="Bulk shop, includes the new air fryer")
    # Charged once so far; tagged as a subscription by hand on the Rules page.
    _add(h, "chase_cc", ago(58), "LINEAR.APP ANNUAL", "Linear", 96.00, "Services", business=True)

    _add(h, "chase_cc", ago(1), "MEIJER STORE #052", "Meijer", 63.27, "Groceries", pending=True)
    _add(h, "chase_cc", ago(0), "STARBUCKS STORE 02871", "Starbucks", 7.85, "Food & Dining", pending=True)
    _add(h, "chase_cc", ago(0), "SHELL OIL 57444", "Shell", 41.16, "Gas & Fuel", pending=True)


def _dividend_days(closed: date) -> list[date]:
    """Quarter ends, oldest first, up to the day the account closed."""
    out, y, m = [], closed.year, (closed.month - 1) // 3 * 3
    for _ in range(8):
        if m <= 0:
            y, m = y - 1, m + 12
        out.append(day_of(y, m, 31))
        m -= 3
    return sorted(out)


def _closed_savings(h: History, closed: date, final: float) -> None:
    """Quarterly dividends on the old credit-union savings, then the balance
    moved to checking on the day it closed."""
    for d in _dividend_days(closed):
        _add(h, "cu_savings", d, "Dividend Earned", "Lakeshore Community CU", -CU_DIVIDEND, "Income")
    _add(h, "cu_savings", closed, "Transfer to Everyday Checking (account closed)", "Internal Transfer", final,
         "Transfer", transfer=True)
    _add(h, "wf_checking", closed, "DEPOSIT LAKESHORE COMMUNITY CU", "Internal Transfer", -final,
         "Transfer", transfer=True)


CU_DIVIDEND = 1.97


def balance_on(h: History, account: str, d: date) -> float:
    """Opening balance plus everything since. A card's balance is money owed,
    so it moves the other way."""
    net = sum(t.amount for t in h.transactions if t.account == account and t.date <= d)
    return round(h.opening[account] + (net if account in CARDS else -net), 2)


# Card -> (statement closes on, autopay day, statement text, thank-you text)
CARD_CYCLE = {
    "chase_cc": (14, 9, "CHASE CREDIT CRD AUTOPAY", "AUTOMATIC PAYMENT - THANK YOU", "Chase"),
    "apple_card": (31, 28, "APPLECARD GSBANK PAYMENT", "ACH DEPOSIT INTERNET TRANSFER", "Apple Card"),
}


def _card_payments(h: History, y: int, m: int) -> None:
    for card, (close_day, pay_day, bank_text, card_text, merchant) in CARD_CYCLE.items():
        paid_on = day_of(y, m, pay_day)
        closed = day_of(*shift_month(y, m, -1), close_day)
        statement = balance_on(h, card, closed) if closed >= h.start else h.opening[card]
        if statement <= 0:
            continue
        # The newest statement is the one that was closed by today.
        if closed <= h.today:
            paid = h.statements.get(card, {}).get("paid")
            h.statements[card] = {"closed": closed, "balance": statement, "due": paid_on, "paid": paid}
        if paid_on > h.today:
            continue
        h.statements[card]["paid"] = (paid_on, statement)
        # A big bill, usually after a trip: savings covers what checking can't.
        short = 2400 - (balance_on(h, "wf_checking", paid_on) - statement)
        if short > 0:
            _move_to_checking(h, paid_on, math.ceil(short / 500) * 500)
        _add(h, "wf_checking", paid_on, bank_text, merchant, statement, "Loan Payments", transfer=True)
        _add(h, card, paid_on, card_text, merchant, -statement, "Transfer", transfer=True)
    for card, (close_day, pay_day, *_rest) in CARD_CYCLE.items():
        # This month's statement may be out already, due next month. It takes
        # over once the one before it is paid.
        closed = day_of(y, m, close_day)
        if (y, m) == (h.today.year, h.today.month) and max(closed, day_of(y, m, pay_day)) <= h.today:
            paid = h.statements.get(card, {}).get("paid")
            h.statements[card] = {"closed": closed, "balance": balance_on(h, card, closed),
                                  "due": day_of(*shift_month(y, m, 1), pay_day), "paid": paid}


def _move_to_checking(h: History, d: date, amount: float) -> None:
    _add(h, "wf_savings", d, "ONLINE TRANSFER TO CHECKING ...4521", "Internal Transfer", amount, "Transfer", transfer=True)
    _add(h, "wf_checking", d, "ONLINE TRANSFER FROM SAVINGS ...7733", "Internal Transfer", -amount, "Transfer", transfer=True)


def _move_to_savings(h: History, d: date, amount: float) -> None:
    _add(h, "wf_checking", d, "ONLINE TRANSFER TO SAVINGS ...7733", "Internal Transfer", amount, "Transfer", transfer=True)
    _add(h, "wf_savings", d, "ONLINE TRANSFER FROM CHECKING ...4521", "Internal Transfer", -amount, "Transfer", transfer=True)


def _savings_moves(h: History, y: int, m: int) -> None:
    """On the 27th, spare cash goes to savings, or a short month is topped
    up. On the last day the savings account pays interest."""
    sweep = day_of(y, m, 27)
    if sweep <= h.today:
        cash = balance_on(h, "wf_checking", sweep)
        if cash > 9400:
            _move_to_savings(h, sweep, round(cash - 8000, -2))
        elif cash < 5600:
            _move_to_checking(h, sweep, round(7000 - cash, -2))
    month_end = day_of(y, m, 31)
    if month_end <= h.today:
        interest = balance_on(h, "wf_savings", month_end) * 0.025 / 12
        _add(h, "wf_savings", month_end, "INTEREST PAYMENT", "Wells Fargo Interest", -interest, "Income")


# ─── Investments ─────────────────────────────────────────────────────────

BROKERAGE_DEPOSIT = 600.00
BROKERAGE_AUTO_BUY = 425.00
ROTH_DEPOSIT = 350.00
OPENING_BROKERAGE_CASH = 6400.00


def _brokerage(h: History, months: list) -> None:
    """The Robinhood account. Its trades are chosen to give every part of the
    Trading Tax page something to show:
      * monthly VOO buys: many lots, some already long-term
      * AAPL sold at a long-term gain
      * F sold at a loss last year
      * MSFT sold at a loss and bought back 18 days later: a wash sale
      * NVDA below what it cost: a tax-loss harvest candidate
    """
    acct = "robinhood"

    def on(months_ago: int, day: int, plus: int = 0) -> date:
        y, m = months[-1 - months_ago]
        return next_business_day(day_of(y, m, day) + timedelta(days=plus))

    def trade(kind: str, ticker: str, d: date, qty: float, name: str) -> None:
        if h.start <= d <= h.today:
            h.trades.append(Trade(acct, d, kind, ticker, round(qty, 4), h.prices.on(ticker, d), name))

    trade("buy", "AAPL", on(24, 7), 14, "BUY APPLE INC")
    trade("buy", "VOO", on(24, 8), 6, "BUY VANGUARD S&P 500 ETF")
    trade("buy", "F", on(20, 11), 60, "BUY FORD MOTOR CO")
    trade("sell", "F", on(14, 13), 60, "SELL FORD MOTOR CO")
    trade("buy", "AAPL", on(7, 21), 5, "BUY APPLE INC")
    trade("buy", "MSFT", on(6, 5), 5, "BUY MICROSOFT CORP")
    trade("buy", "NVDA", on(4, 18), 9, "BUY NVIDIA CORP")
    trade("sell", "AAPL", on(3, 10), 5, "SELL APPLE INC")
    trade("sell", "MSFT", on(2, 3), 5, "SELL MICROSOFT CORP")
    trade("buy", "MSFT", on(2, 3, plus=18), 3, "BUY MICROSOFT CORP")
    for y, m in months:
        deposit = next_business_day(day_of(y, m, 16))
        if deposit <= h.today:
            h.trades.append(Trade(acct, deposit, "deposit", "CASH", 0, -BROKERAGE_DEPOSIT, "ACH DEPOSIT"))
        buy = next_business_day(day_of(y, m, 16) + timedelta(days=2))
        if buy <= h.today:
            trade("buy", "VOO", buy, BROKERAGE_AUTO_BUY / h.prices.on("VOO", buy), "BUY VANGUARD S&P 500 ETF")
        if m % 3 == 0:
            paid = next_business_day(day_of(y, m, 22))
            held = sum(t.quantity for t in h.trades if t.ticker == "VOO" and t.kind == "buy" and t.date < paid)
            if held and paid <= h.today:
                h.trades.append(Trade(acct, paid, "dividend", "VOO", 0, -round(held * 1.62, 2), "CASH DIVIDEND VOO"))


# Bought automatically: how each contribution is split, and what was already
# there two years ago (shares, and what they had cost relative to their value).
AUTO_INVEST = {
    "fidelity_401k": ({"FXAIX": 0.55, "FZROX": 0.35, "VBTLX": 0.10}, {"FXAIX": 212.418, "FZROX": 836.902, "VBTLX": 604.55}, 0.78),
    "fidelity_roth": ({"VOO": 0.5, "FXAIX": 0.5}, {"VOO": 31.204, "FXAIX": 68.77}, 0.84),
    "healthequity_hsa": ({"FXAIX": 1.0}, {"FXAIX": 29.35}, 0.88),
}
HSA_CASH = 2000.00


def _retirement_accounts(h: History, months: list) -> None:
    """401(k) and HSA money comes out of the paycheck before it reaches the
    bank, so it shows up here and not among the transactions."""
    paydays = PaySchedule(BIWEEKLY, anchor=date(2025, 1, 10)).paydays(h.start, h.today)
    contributions = {
        "fidelity_401k": [(d, 474.00) for d in paydays],
        "fidelity_roth": [(next_business_day(day_of(y, m, 18)), ROTH_DEPOSIT) for y, m in months],
        "healthequity_hsa": [(d, 118.00) for d in paydays],
    }
    for acct, (split, _held, _cost) in AUTO_INVEST.items():
        h.contributions[acct] = [
            (d, ticker, amount * share / h.prices.on(ticker, d), amount * share)
            for d, amount in contributions[acct] if d <= h.today for ticker, share in split.items()
        ]


# ─── A balance for every day ─────────────────────────────────────────────

def _loan_balances(h: History, terms: LoanTerms) -> dict[date, float]:
    """Walk back from today's balance, undoing one payment at a time."""
    out, balance = {}, terms.balance
    for d in reversed(h.days):
        out[d] = balance
        if d == day_of(d.year, d.month, terms.day):
            balance = (balance + terms.payment) / (1 + terms.rate / 12)
    return out


def _daily_balances(h: History, home_value: float, closed_savings: tuple[date, float]) -> None:
    days = h.days
    moves = defaultdict(lambda: defaultdict(float))
    for t in h.transactions:
        moves[t.account][t.date] += t.amount
    for acct, opening in h.opening.items():
        balance, sign = opening, (1 if acct in CARDS else -1)
        h.balances[acct] = {}
        for d in days:
            balance += sign * moves[acct][d]
            h.balances[acct][d] = round(balance, 2)

    closed, final = closed_savings
    dividends = _dividend_days(closed)
    h.balances["cu_savings"] = {
        d: 0.0 if d >= closed else round(final - CU_DIVIDEND * sum(1 for x in dividends if x > d), 2) for d in days}

    for key, pieces in h.loans.items():
        walks = [_loan_balances(h, p) for p in pieces]
        h.balances[key] = {d: round(sum(w[d] for w in walks), 2) for d in days}

    # The house: a new estimate on the 10th of each month.
    def estimate(y: int, m: int) -> float:
        ago = (h.today.year - y) * 12 + h.today.month - m
        if day_of(*shift_month(y, m, 1), 10) > h.today:
            return home_value
        wobble = rng_for("home", y, m).uniform(0.996, 1.004)
        return round(home_value * (1 - 0.0029 * ago) * wobble, -2)

    h.balances["home"] = {
        d: estimate(d.year, d.month) if d.day >= 10 else estimate(*shift_month(d.year, d.month, -1)) for d in days}

    # Brokerage: cash plus shares at that day's price.
    held: dict[str, Position] = defaultdict(Position)
    lots: dict[str, list] = defaultdict(list)
    cash, i = OPENING_BROKERAGE_CASH, 0
    h.balances["robinhood"] = {}
    for d in days:
        while i < len(h.trades) and h.trades[i].date <= d:
            t = h.trades[i]
            i += 1
            if t.kind == "buy":
                cash -= t.quantity * t.price
                lots[t.ticker].append([t.quantity, t.price])
            elif t.kind == "sell":                      # first in, first out
                cash += t.quantity * t.price
                left = t.quantity
                while left > 1e-9:
                    lot = lots[t.ticker][0]
                    used = min(left, lot[0])
                    lot[0] -= used
                    left -= used
                    if lot[0] <= 1e-9:
                        lots[t.ticker].pop(0)
            else:
                cash -= t.price                         # negative: money in
        value = sum(q * h.prices.on(k, d) for k, ls in lots.items() for q, _ in ls)
        h.balances["robinhood"][d] = round(cash + value, 2)
    for ticker, ls in lots.items():
        if ls:
            held[ticker] = Position(round(sum(q for q, _ in ls), 4), round(sum(q * p for q, p in ls), 2))
    held["CASH"] = Position(round(cash, 2), round(cash, 2))
    h.positions["robinhood"] = dict(held)

    for acct, (_split, opening, cost_ratio) in AUTO_INVEST.items():
        pos = {k: Position(q, q * h.prices.on(k, h.start) * cost_ratio) for k, q in opening.items()}
        queue, i = h.contributions[acct], 0
        idle = HSA_CASH if acct == "healthequity_hsa" else 0.0
        h.balances[acct] = {}
        for d in days:
            while i < len(queue) and queue[i][0] <= d:
                _, ticker, qty, dollars = queue[i]
                i += 1
                pos.setdefault(ticker, Position())
                pos[ticker].quantity += qty
                pos[ticker].cost += dollars
            h.balances[acct][d] = round(idle + sum(p.quantity * h.prices.on(k, d) for k, p in pos.items()), 2)
        if idle:
            pos["CASH"] = Position(idle, idle)
        h.positions[acct] = {k: Position(round(p.quantity, 4), round(p.cost, 2)) for k, p in pos.items()}
