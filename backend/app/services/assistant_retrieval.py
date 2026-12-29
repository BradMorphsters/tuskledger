"""Retrieve-then-narrate brain for 'Ask Tusk' — the trustworthy replacement for the old
narrate-a-fixed-blob design.

Why this exists: the previous assistant handed the model a FIXED snapshot (four aggregates) built
blind to the question, then asked it to narrate. When a question fell outside those aggregates
("single most expensive purchase", "last week"), the model had no grounded data and improvised —
it passed off a *merchant total* as a single transaction and even fabricated a date. The guardrail
("never invent a number") was only requested in the prompt, never enforced.

This module flips the order:

  1. ROUTE the question to a specific intent + time window (deterministic keyword router).
  2. RETRIEVE the exact rows that answer it with a deterministic DB query.
  3. ANSWER from those rows with a deterministic template — so the figure selection never touches
     the LLM. For the open-ended path (no intent matched) the model may narrate, but ONLY if every
     number it speaks is present in the retrieved data (``grounding_ok``); otherwise it refuses.

Net effect: a fabricated figure can't reach the user. Every answer also carries ``rows`` so the UI
can show the receipts. Read-only by construction — only SELECTs, never a write.
"""
from __future__ import annotations

import logging
import re
from datetime import date, timedelta
from typing import Optional

from sqlalchemy import func

from app.config import settings
from app.models.transaction import Transaction

_log = logging.getLogger(__name__)


# ── formatting ───────────────────────────────────────────────────────────
# "Today" for the current answer() call. The router's parse_window may hand a retriever an `end` that is
# NOT today (e.g. "last month" → Aug 31); retrievers that need the real calendar today read this instead
# of date.today() so tests and the eval harness can pin the clock. Single-user app: a module global is fine.
_TODAY: Optional[date] = None


def _now() -> date:
    return _TODAY or date.today()


def _fmt_day(iso: str) -> str:
    """'2026-09-01' → 'Sep 1' (adds the year when it isn't this year) — dates are read aloud, ISO isn't
    how people say them."""
    try:
        d = date.fromisoformat(str(iso)[:10])
        return f"{d.strftime('%b')} {d.day}" + (f", {d.year}" if d.year != _now().year else "")
    except (TypeError, ValueError):
        return str(iso)


def _fmt_month_year(iso: str) -> str:
    """'2045-01-29' → 'January 2045' — payoff horizons don't need a day."""
    try:
        d = date.fromisoformat(str(iso)[:10])
        return d.strftime("%B %Y")
    except (TypeError, ValueError):
        return str(iso)


def _in(label: str) -> str:
    """'in the last 30 days' but 'this month' / 'last month' / 'today' — calendar labels already read as
    adverbs, so prefixing 'in' produces 'in this month'."""
    lbl = (label or "").strip()
    if re.match(r"^(this|last|today|yesterday|so far|since|in |on )", lbl):
        return lbl
    return f"in {lbl}"


def _money(n) -> str:
    try:
        return "${:,.2f}".format(float(n)) if float(n) % 1 else "${:,.0f}".format(float(n))
    except (TypeError, ValueError):
        return "$?"


# ── time-window parsing ──────────────────────────────────────────────────
_MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september",
           "october", "november", "december"]


def _month_index(word: str) -> int:
    w = (word or "").lower()[:3]
    for i, m in enumerate(_MONTHS, start=1):
        if m.startswith(w):
            return i
    return 1

_NUMWORD = {"a": 1, "an": 1, "one": 1, "two": 2, "couple": 2, "a couple": 2, "three": 3, "few": 3, "a few": 3,
            "four": 4, "five": 5, "six": 6, "seven": 7, "eight": 8, "nine": 9, "ten": 10, "eleven": 11,
            "twelve": 12, "eighteen": 18}
_N_RE = r"(\d{1,3}|a couple|a few|an?|one|two|couple|three|few|four|five|six|seven|eight|nine|ten|eleven|twelve|eighteen)"
_AGO_RE = re.compile(r"\b" + _N_RE + r"(?: of)? (day|week|month|year)s? ago\b")
_LAST_N_RE = re.compile(r"\b(?:past|last|previous|prior)\s+" + _N_RE + r"(?: of)?\s+(day|week|month|year)s\b")


def _n(word: str) -> int:
    return int(word) if word.isdigit() else _NUMWORD.get(word, 1)


def _months_back(d: date, n: int) -> date:
    """The same day-of-month `n` months earlier (clamped to that month's length)."""
    idx = d.year * 12 + (d.month - 1) - n
    y, m = divmod(idx, 12)
    last = (date(y + (m == 11), (m + 1) % 12 + 1, 1) - timedelta(days=1)).day
    return date(y, m + 1, min(d.day, last))


def parse_window(question: str, today: Optional[date] = None) -> tuple[date, date, str]:
    """Map natural-language time phrases to (start, end, label). CALENDAR periods ('this month',
    'last year') are real calendar boundaries — NOT rolling windows; 'this month' = the 1st to today,
    not the last 30 days. Default = last 30 days."""
    today = today or date.today()
    q = (question or "").lower()
    if "yesterday" in q:
        d = today - timedelta(days=1)
        return d, d, "yesterday"
    if "today" in q:
        return today, today, "today"
    # "3 days ago" (that day), "a week ago" / "2 weeks ago" (that week), "2 months ago" (that calendar
    # month). A point in the past, never an average.
    ago = _AGO_RE.search(q)
    if ago:
        n, unit = _n(ago.group(1)), ago.group(2)
        if unit == "day":
            d = today - timedelta(days=n)
            return d, d, f"on {d.strftime('%b')} {d.day}"
        if unit == "week":
            e = today - timedelta(days=7 * n)
            return e - timedelta(days=6), e, f"in the week ending {e.strftime('%b')} {e.day}"
        if unit == "month":
            first = _months_back(today.replace(day=1), n)
            last = _months_back(today.replace(day=1), n - 1) - timedelta(days=1)
            return first, last, f"in {first.strftime('%B')}" + (f" {first.year}" if first.year != today.year else "")
        return date(today.year - n, 1, 1), date(today.year - n, 12, 31), f"in {today.year - n}"
    # "since March" / "since the start of the year" → from that point to today
    ms = re.search(r"\bsince\s+(january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec)\b", q)
    if ms:
        mi = _month_index(ms.group(1))
        yr = today.year if mi <= today.month else today.year - 1
        return date(yr, mi, 1), today, f"since {date(yr, mi, 1).strftime('%B')}"
    if re.search(r"\bsince (the )?(start|beginning) of (the|this) year\b|\bsince january 1\b", q):
        return date(today.year, 1, 1), today, "this year"
    # a named month ("in July", "for August") — the most recent instance of that month
    mn = re.search(r"\b(?:in|for|during|back in)?\s*\b(january|february|march|april|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sept|sep|oct|nov|dec)\b", q)
    if mn and not re.search(r"\b(may)\b", q):   # 'may' is too ambiguous as a bare word
        mi = _month_index(mn.group(1))
        yr = today.year if mi <= today.month else today.year - 1
        first = date(yr, mi, 1)
        last = (date(yr + (mi == 12), (mi % 12) + 1, 1) - timedelta(days=1))
        return first, min(last, today), first.strftime("%B")
    # weekends: "this weekend" = the most recent Sat–Sun; "last weekend" = the one before
    if re.search(r"\b(this|last|past|the) weekend\b", q):
        back = (today.weekday() + 2) % 7            # days since the most recent Saturday
        sat = today - timedelta(days=back)
        if re.search(r"\blast weekend\b", q) and back < 2:
            sat -= timedelta(days=7)
        return sat, min(sat + timedelta(days=1), today), "last weekend" if "last" in q else "this weekend"
    mp = re.search(r"\b(?:past|last)\s+(\d{1,3})\s+days\b", q)
    if mp and int(mp.group(1)) not in (7, 30, 90):
        n = int(mp.group(1))
        return today - timedelta(days=n), today, f"the last {n} days"
    # "the last two weeks", "past 6 months", "last 2 years" — rolling, back from today. ("last 3
    # months" and "past 12 months" keep their long-standing 90-day / 12-month wording below.)
    ln = _LAST_N_RE.search(q)
    if ln and not (ln.group(2) == "day" or (ln.group(2) == "month" and _n(ln.group(1)) in (3, 12))):
        n, unit = _n(ln.group(1)), ln.group(2)
        if unit == "week":
            return today - timedelta(days=7 * n), today, f"the last {n} weeks" if n > 1 else "the last 7 days"
        if unit == "month":
            return (_months_back(today, n), today, f"the last {n} months") if n > 1 else (today - timedelta(days=30), today, "the last 30 days")
        return _months_back(today, 12 * n), today, f"the last {n} years" if n > 1 else "the last 12 months"
    # calendar month-to-date / last calendar month
    if re.search(r"\b(this month|month[ -]to[ -]date|\bmtd\b|so far this month)\b", q):
        return today.replace(day=1), today, "this month"
    if re.search(r"\blast month\b", q):
        last_end = today.replace(day=1) - timedelta(days=1)
        return last_end.replace(day=1), last_end, "last month"
    if re.search(r"\b(this|last|past|recent|the)\s+week\b|\bpast 7 days\b|\blast 7 days\b|\b7 days\b", q):
        return today - timedelta(days=7), today, "the last 7 days"
    if re.search(r"\b(quarter|past 90 days|last 90 days|3 months|three months|last quarter)\b", q):
        return today - timedelta(days=90), today, "the last 90 days"
    # calendar year-to-date / last calendar year
    if re.search(r"\b(this year|year[ -]to[ -]date|\bytd\b|so far this year)\b", q):
        return date(today.year, 1, 1), today, "this year"
    if re.search(r"\blast year\b", q):
        return date(today.year - 1, 1, 1), date(today.year - 1, 12, 31), "last year"
    if re.search(r"\b(past year|past 12 months|12 months)\b", q):
        return today - timedelta(days=365), today, "the last 12 months"
    return today - timedelta(days=30), today, "the last 30 days"


# ── intent routing (deterministic keyword router) ────────────────────────
_SUPERLATIVE = re.compile(r"\b(most expensive|priciest|biggest|largest|highest|dearest|costliest|single largest|single biggest)\b")
_MERCHANT = re.compile(r"\b(merchant|store|vendor|retailer|where (do|did) i (spend|shop))\b")
# "asset" cues — a question about an ACCOUNT-level component of net worth (which account/asset is
# biggest). Critical: "largest piece of my net worth" is an asset question. NOTE: holding/position/
# stock are intentionally NOT here — those route to the holding-level `holdings` retriever instead.
_ASSET = re.compile(r"\b(net ?worth|asset|account|piece|chunk|portion|component|stake)\b")
_HOLDING = re.compile(r"\b(holdings?|positions?|stocks?|shares?|equit(y|ies)|etfs?|ticker)\b")
_NETWORTH_TOTAL = re.compile(r"\b(net ?worth|how much (am i|i'm) worth)\b")
# Total ASSETS (gross) and total LIABILITIES — distinct from net worth; all answered by net_worth().
_ASSETS_TOTAL = re.compile(r"\b(total assets|gross assets|all (of )?my assets|value of (all |my )?assets|how much .*\bin assets\b|what('?s| is| are) (the value of )?(all )?my assets|my total assets)\b")
_LIABS_TOTAL = re.compile(r"\b(total liabilities|my liabilities|total debt|how much (do i owe|debt do i)|how much debt)\b")
# Liquid cash across checking/savings (NOT a single account, NOT cash flow).
_CASH = re.compile(r"\b(cash balance|how much cash|cash on hand|total cash|liquid cash|cash position|in cash\b|cash do i have)\b")
_SPEND = re.compile(r"\b(purchase|transaction|charge|buy|bought|expense|item|thing|spent|spend|paid|payment)\b")
# "Leave this out" words. Neither a category nor a merchant extractor understands them on its own.
_EXCLUDE = re.compile(r"\b(excluding|exclude|except for|except|besides|other than|not counting|not including|apart from|"
                      r"aside from|outside of|ignoring|leaving out|leave out|without|minus)\b")
_MONTH_WORDS = r"january|february|march|april|june|july|august|september|october|november|december"


def _intent_for(q: str) -> Optional[str]:
    q = q.strip()
    # 0) greetings / capability questions
    if re.fullmatch(r"(hi|hello|hey|yo|howdy|good (morning|afternoon|evening)|hi tusk|hello tusk|hey tusk|thanks|thank you|help)[!. ]*", q) \
            or re.search(r"\b(what can (you|i) (do|ask)|how do (you|i) (work|use this)|what do you know)\b", q):
        return "help"
    # 0a) advice — Tusk reports, it doesn't recommend
    if re.search(r"^(should i|shall i|do you think i should)\b|\b(is it (a good idea|smart|wise|worth it) to)\b|\bwhat should i (do|buy|sell|pay)\b|\brecommend\b", q) \
            and not re.search(r"\bhow much should i\b", q):
        return "advice"
    # 0a1) "what if I paid an extra $200 a month" → the What If page's simulation
    if re.search(r"^(and )?what if\b|\bwhat (happens|would happen|changes) if\b|\bhow (much )?(sooner|faster) .*\bif i\b", q):
        return "what_if"
    # 0a2) exclusions ("besides groceries", "not counting the mortgage"). Answering about the very
    #      thing the person asked to leave out is the worst kind of wrong, so this runs before every
    #      rule that could grab the excluded word. Spending totals can do the subtraction; anything
    #      else says plainly that it can't.
    ex = _EXCLUDE.search(q)
    if ex and not _NON_RECURRING.search(q):
        strong = ex.group(1) not in ("without", "minus")
        if re.search(r"\b(spend|spent|spending|expenses?|outflow|outgoings?)\b", q) \
                and not re.search(r"\b(budget|average|typical|usual|biggest|largest|top|most|compare|versus|vs)\b", q):
            return "spending_excluding"
        if strong:
            return "unsupported_exclusion"
    # 0b) affordability → safe-to-spend
    if re.search(r"\b(afford|can i (buy|spend|swing)|safe to spend|okay to spend|ok to spend|room to spend|after (my |the )?bills|left after bills|until payday)\b", q):
        return "affordability"
    # 0c) pay schedule / extra-paycheck months (before next_paycheck: "how
    # often do we get paid" is about the rhythm, not the next date)
    if re.search(r"\b((three|3|third|extra|bonus|3rd)[- ]paychecks?|(three|3)[- ]pay ?(day|check)|paycheck months?|pay (schedule|frequency|cycle|calendar)|how often (do|does) (i|we|my \w+|\w+) (get )?paid|(bi-?weekly|semi-?monthly|twice a month|every other (week|friday)) (pay|paycheck)s?)\b", q):
        return "pay_schedule"
    # 0c') "when will I be debt free" / "when is the mortgage paid off": about loans, though
    # "when ... paid" reads like a payday question.
    if re.search(r"\bdebt[- ]?free\b|\bout of debt\b", q) or (
            re.search(r"\bpa(y|id) (it |them )?off\b", q) and re.search(r"\b(mortgage|loans?|debts?|car|heloc)\b", q)):
        return "loan_detail"
    # 0c) next paycheck / payday
    if re.search(r"\b(next (paycheck|pay ?day|deposit from work)|when('?s| is| do (i|we)| will (i|we)| does (my \w+|\w+)) .*\b(paid(?! off)|payday|paycheck)|pay ?day)\b", q):
        return "next_paycheck"
    # 0d) unusual / suspicious / anomalies / price changes
    if re.search(r"\b(unusual|weird|strange|odd|suspicious|anomal\w*|out of the ordinary|anything (i should|to) (worry|know) about|red flags?|price (hike|increase)s?|went up|charging me more|(get|got|gotten|become) more expensive|gone up)\b", q) \
            and not re.search(r"\bnet ?worth\b", q):
        if re.search(r"\b(gone up|went up)\b", q) and re.search(r"\b(spend|spending|expenses|budget)\b", q) \
                and not re.search(r"\b(unusual|weird|strange|odd|suspicious|price|charging)\b", q):
            return "spending_compare"
        return "unusual_charges"
    # 0d1) the month in review ("how was last month", "anything to review for November")
    if re.search(r"\b(monthly|month[- ]end|end[- ]of[- ]month) (review|recap|close|check ?up)\b", q) \
            or re.search(r"\b(review|recap|close out|sum up|summari[sz]e|summary of|rundown of|how (was|did)) .{0,12}\b(last month|this month|the month|" + _MONTH_WORDS + r")\b", q) \
            or re.search(r"\b(anything|what) (do i need |should i |to )?(to )?(review|check|look at|clean up)\b", q):
        return "monthly_review"
    # 0e) "how am I doing / what's new / summary" → the proactive briefing
    if re.search(r"^(how am i doing|how'?s it (going|looking)|how are things( looking)?|what'?s new|what'?s (up|going on)|anything new)[?!. ]*$", q) \
            or re.search(r"\b(summary|summarize|rundown|overview|recap|briefing|catch me up|the headlines|big picture)\b", q):
        return "briefing"
    # 0f) "did I pay the mortgage / is the card payment made"
    if re.search(r"\b(did i pay|have i paid|was .* paid|is .* (payment )?(made|posted|paid|through)|did (the|my) .* (payment|autopay) (go|post|clear))\b", q) \
            and re.search(r"\b(mortgage|card|rent|loan|bill|payment)\b", q):
        return "payment_made"
    # 0g0) visit frequency at a store
    if re.search(r"\b(how often|how many times|how frequently)\b", q) and re.search(r"\b(go to|shop at|visit|eat at|stop at|at|buy from|order from)\b", q):
        return "merchant_spend"
    # 0g1) "why is my spending up / higher" → month-vs-month with category drivers
    if re.search(r"\b(why|what('?s| is) driving|what drove)\b", q) and re.search(r"\b(spend|spending|spent|expenses?)\b", q):
        return "spending_compare"
    # 0g) counts
    if re.search(r"\bhow many (transactions?|purchases?|charges?|times did i (buy|shop|spend))\b", q) and not re.search(r"\bat\b", q):
        return "spending_total"
    # 0h) money-on-hand phrasings
    if re.search(r"^(how much money do i have|what('?s| is) my balance|how much do i have)[?!. ]*$", q) \
            or re.search(r"\bchecking and savings\b|\bsavings and checking\b|\bhow much money (do i have|is there)\b", q):
        return "cash_balance"
    # 0i) "how much did I save / have I saved" over a period → in vs out
    if re.search(r"\bhow much (did|have) i save[d]?\b|\bincome (vs\.?|versus|and|compared to|against) (my )?spend", q):
        return "cash_flow"
    # 0j) "how much is left this month" → budget remaining
    if re.search(r"\b(left|remaining) (this month|for the month|to spend)\b", q):
        return "budget_status"
    # 0k) per-week averages
    if re.search(r"\b(per week|a week|each week|every week|weekly)\b", q) and re.search(r"\b(usually|typically|on average|average|spend|spending)\b", q) \
            and not re.search(r"\bweeks? ago\b", q):
        return "monthly_average"
    # 0l) "average grocery bill" is a purchase-size question, not a due-date one
    if re.search(r"\b(average|typical|usual)\b.{0,20}\b(bill|run|trip|order|purchase)\b", q):
        return "average_spend"
    superl = bool(_SUPERLATIVE.search(q))
    # "top 3 expenses", "top purchases" → individual largest transactions
    if re.search(r"\btop\s*\d*\s*(expenses?|purchases?|transactions?|charges?|buys?|spends?)\b", q):
        return "largest_transactions"
    # "where does my money go" / "what am I spending most on" → category breakdown
    if re.search(r"\bwhere (does|is|did|do) (most of )?(my|the) money (go|going|went)\b|\bwhat (am i|do i|did i) spend(ing)? (the )?most on\b|\bbreak ?down\b.*\bspend", q):
        return "top_categories"
    # "am I saving money" → in vs out (savings RATE is handled later by its own rule)
    if re.search(r"\b(am i saving|saving (any )?money|did i save|save any(thing)?|in the (black|red)|living within my means)\b", q) \
            and not re.search(r"\bsavings? rate\b|\bhow much\b|\b(each|per|a|every) month\b", q):
        return "cash_flow"
    # "when is the mortgage/card due" → the bill, not the loan's payoff math
    if re.search(r"\bdue\b", q) and re.search(r"\b(mortgage|card|bill|payment|rent|loan)\b", q) and not re.search(r"\boverdue\b", q):
        return "upcoming_bills"
    # "what do I owe on the card" / "card balance" → that account's balance
    if re.search(r"\b(credit )?card\b", q) and re.search(r"\b(owe|balance|statement)\b", q) and not re.search(r"\b(interest|apr|payoff|paid off)\b", q):
        return "account_balance"
    # "$X a month on utilities" → per-month average for a category/merchant
    if re.search(r"\b(a month|per month|each month|every month|monthly)\b", q) and re.search(r"\b(spend|spending|spent|pay|paying|cost)\b", q) \
            and not re.search(r"\b(this month|last month)\b", q):
        return "monthly_average"
    has_spend_verb = bool(re.search(r"\b(spend|spent|spending|paid?|pay)\b", q))
    spend_ctx = has_spend_verb or "how much" in q          # "how much at Costco" has no spend verb
    invest_ctx = bool(_HOLDING.search(q) or re.search(r"\b(invest(ed|ment|ments)?|portfolio)\b", q))
    # Home equity = real-estate value − mortgage. Route to its own retriever (and keep the word
    # "equity" from mis-routing into the stock-holdings retriever).
    if re.search(r"\bequity\b", q) and re.search(r"\b(house|home|property|real estate)\b", q):
        return "home_equity"
    # agent-trading status (read-only) — BEFORE holdings so "agent positions" doesn't become a
    # holdings query; "pending approval / proposals" route here too.
    if re.search(r"\b(agent|auto-?trad|trading bot|the bot|sleeve)\b", q) \
            or re.search(r"\bpending\b.*\bapprov|\bto approve\b|\bproposals?\b|\bwaiting (for )?approval\b", q):
        return "agent_status"
    # market signals (sector rotation + congressional/insider activity)
    if re.search(r"\b(rotation|sector (heat\w*|rotat\w*)|heating up|cooling (down|off)?|warming up|congress(ional)?|insider|political (flow|trade|activity)|government contract|lobby(ing)?)\b", q):
        return "market_signals"
    # trading tax — realized gains, wash sales, loss carryover, short/long term (before holdings)
    if re.search(r"\b(realized (gain|loss|p&?l)|capital gains?|wash sales?|trading tax|tax[- ]loss|gains? this year)\b", q) \
            or re.search(r"\bcarr(y|ies|ied) (over|forward)\b|\bcarry(over|forward)\b|\bloss carr", q) \
            or re.search(r"\b(short|long)[- ]?term (gain|loss|capital)", q):
        return "trading_tax"
    # whole-year tax estimate ("what will I owe in April", "am I getting a refund", "my tax bracket")
    if re.search(r"\btax(es)? (estimate|bill|refund|return|bracket|rate|picture|situation|liability)\b|\b(estimated?|federal|state|income) tax(es)?\b"
                 r"|\b(owe|pay|paying|get back|getting back|refund)\b.{0,30}\b(tax(es)?|irs|april|uncle sam)\b"
                 r"|\b(tax(es)?|irs)\b.{0,30}\b(owe|refund|get back|getting back|this year|next year|in april)\b"
                 r"|\bhow (big|much) (is|will) (my|our) refund\b|\b(my|our) refund (going to|will) be\b"
                 r"|\b(marginal|effective) (tax )?(rate|bracket)\b|\bwithh(eld|olding)\b|\bsafe harbor\b|\bunderpayment\b", q) \
            and not re.search(r"\b(property|sales|real estate) tax", q):
        return "tax_estimate"
    # holding-level investment questions (one ticker, mover, biggest holding, gain/loss, allocation)
    if (_HOLDING.search(q)
            or re.search(r"\b(best|worst|top)\b.*\b(perform\w*|mover|gainer|loser|winner|up the most|down the most)\b", q)
            or (invest_ctx and re.search(r"\b(gain|loss|gained|lost|return|allocat|cost basis|how am i doing)\b", q))
            or re.search(r"\bhow much have i (gained|lost|made)\b", q)        # gain/return default → investments
            or re.search(r"\b(asset allocation|unrealized (gain|loss|p&?l)|cost basis|portfolio allocation)\b", q)):
        return "holdings"
    # 1c) HSA
    if re.search(r"\bhsa\b|health savings", q):
        return "hsa"
    # 1d) retirement savings (NOT a specific-account balance — let account_balance handle "roth balance")
    if re.search(r"\b(retirement|retire|401\(?k\)?|403b|\bira\b|\broth\b|pension)\b", q) and not re.search(r"\bbalance\b", q):
        return "retirement"
    # 1e) loan / mortgage detail
    if re.search(r"\b(mortgage|loan|payoff|paid off|amortiz|interest rate|total interest|how much interest|lifetime interest|owe on|car payment|heloc|student loan)\b", q):
        return "loan_detail"
    # 1f) business P&L — but NOT when it's actually an ACCOUNT question (e.g. an account literally
    #     named "Business Checking"). "business checking/savings/balance" → account_balance instead.
    if (re.search(r"\bbusiness\b", q) and not re.search(r"\b(checking|savings|account|balance|brokerage|debit|card|money market)\b", q)) \
            or re.search(r"schedule ?c|profit margin", q):
        return "business"
    # 2a) largest DEBT / biggest loan ('largest piece of debt') — before largest_assets, which would
    #     grab "piece" and answer with the biggest ASSET.
    if (superl and re.search(r"\b(debt|liabilit|loan|owe|mortgage)\b", q)) or re.search(r"\bowe (the )?most\b", q):
        return "loan_detail"
    # 2) largest ACCOUNT-level component of net worth (asset wins over spend) — but NOT a debt question
    if superl and _ASSET.search(q) and not re.search(r"\b(debt|liabilit|loan|owe)\b", q):
        return "largest_assets"
    # 3) net-worth CHANGE over time
    if _NETWORTH_TOTAL.search(q) and re.search(r"\b(change|changed|trend|grow|grew|growth|over time|progress|gone (up|down)|up or down|since|this (year|month))\b", q):
        return "net_worth_change"
    # 4) net worth / total assets / total liabilities — all from the authoritative snapshot
    #    ('total assets' ≠ net worth, so it must NOT just return the net-worth figure)
    if not superl and (_NETWORTH_TOTAL.search(q) or _ASSETS_TOTAL.search(q) or _LIABS_TOTAL.search(q)):
        return "net_worth"
    # 4b) liquid cash balance (before account_balance, which would treat "cash" as a named account)
    if _CASH.search(q):
        return "cash_balance"
    # 4c) financial health score / debt-to-assets
    if re.search(r"\b(financial (health|pulse)|health score|how healthy.*financ|debt.to.assets?|debt ratio)\b", q):
        return "financial_pulse"
    # 4d) day-of-week spending ('typical Monday spending') — before spending_total grabs it
    if re.search(r"\b(monday|tuesday|wednesday|thursday|friday|saturday|sunday|day of (the )?week|which day)\b", q) \
            and re.search(r"\bspend|spending|spent\b", q):
        return "day_of_week"
    # 4e) investment transactions (buys/sells/dividends) — NOT spending transactions
    if re.search(r"\b(investment (transactions?|activity|history)|my (dividends?|trades?)|what (stocks?|shares?) did i (buy|sell)|buys and sells)\b", q):
        return "investment_transactions"
    # 4f) average per month (before income/spending totals)
    if re.search(r"\b(average|avg|typical|on average).{0,20}\b(per month|a month|monthly|each month)\b|\bmonthly average\b", q):
        return "monthly_average"
    # 5) savings rate
    if re.search(r"\b(savings? rate|how much (am i|i'm) saving|am i saving enough|save each month|saving per month)\b", q):
        return "savings_rate"
    # 6) goals
    if re.search(r"\b(goals?|on track (for|to)|saving (up )?for|toward(s)? my|how close am i)\b", q):
        return "goals"
    # 7) accounts overview / list (totals come from net_worth; this is the per-account list)
    if re.search(r"\b(my accounts|what accounts|how many accounts|list .*accounts|all my accounts|account balances)\b", q):
        return "accounts_overview"
    # 8) stale accounts
    if re.search(r"\b(stale|out of date|outdated|need(s)? (updating|a refresh|to sync)|last updated|not synced)\b", q):
        return "stale_accounts"
    # 9) one account's balance — but NOT 'projected balance' / 'balance go negative' (→ forecast).
    #    Catches "what's in my [personal] checking", "how much in my savings", "<type> balance".
    if (re.search(r"\bbalance\b", q) and not re.search(r"projected|forecast|go(ing)? negative|in \d+ days|run out", q)) \
            or re.search(r"\b(how much (is |')?(in|s in)|what('?s| is) (in|the balance of)|how much.*\bhave in)\b.*\b(checking|savings|account|brokerage|money market|cash management)\b", q) \
            or re.search(r"\b(checking|savings|brokerage|money market|credit card) (account )?balance\b", q):
        return "account_balance"
    # 10) per-category budget ("am I over on dining", "how much left in my X budget")
    if re.search(r"\bbudgets?\b", q) and (re.search(r"\b(on|for|in|my)\b", q) and _HAS_CATEGORY_HINT.search(q)):
        return "budget_category"
    if re.search(r"\b(left in|remaining in|over on|under on|how much of my)\b.*\bbudgets?\b", q):
        return "budget_category"
    # "am I over on dining" — over/under on a category, even without the word 'budget'
    if re.search(r"\b(over|under) on\b", q) and _HAS_CATEGORY_HINT.search(q):
        return "budget_category"
    # 11) budget status (general; "budgets?" so "all budgets" matches too)
    if re.search(r"\b(budgets?|over ?budget|on ?track|overspend(ing)?)\b", q):
        return "budget_status"
    # 12) cash-flow forecast / runway / lowest point (forward-looking)
    if re.search(r"\b(runway|forecast|projected (balance|cash)|run out of (money|cash)|how long (will|can) my (money|cash)|months of (cash|expenses)|emergency fund last|go(ing)? negative|balance .*negative|low(est)? (point|balance|cash)|cash .*low point|when.*lowest)\b", q):
        return "cash_flow_forecast"
    # 13) upcoming bills
    if re.search(r"\b(bills?|due|upcoming|owe soon|payments? due)\b", q):
        return "upcoming_bills"
    # 13b) "largest NON-recurring / one-off charge" — the negation wins over the word "recurring"
    if _NON_RECURRING.search(q) and (superl or re.search(r"\btop\b", q) or _SPEND.search(q)):
        return "largest_transactions"
    # 14) subscriptions / recurring (+ "what can I cancel", "when's my next X charge")
    if re.search(r"\b(subscriptions?|recurring|memberships?|streaming|monthly charges?|cancel)\b", q) \
            or re.search(r"\bnext\b.*\b(charge|renewal)\b", q):
        return "subscriptions"
    # 15) income SOURCES ("where does my income come from")
    if re.search(r"\bincome sources?\b|\bwhere (does|do) my (income|money|paychecks?) come from\b|\bbiggest (income |)source\b", q):
        return "income_sources"
    # 16) income / deposits total
    if re.search(r"\b(income|earn(ed|ings)?|paycheck|salary|deposits?|get paid|got paid|take[- ]?home|how much did i (make|earn|bring))\b", q):
        return "income_total"
    # 17) cash flow (historical in/out)
    if re.search(r"\bcash ?flow\b|\bin (and|vs\.?) out\b|money (coming|going)", q):
        return "cash_flow"
    # 17a0) duplicate charges
    if re.search(r"\b(duplicate|charged twice|billed twice|double[- ]charg|same (merchant|charge|amount) twice|pay\w* (the )?same .* twice)\b", q):
        return "duplicate_charges"
    # 17a1) average / typical purchase size
    if re.search(r"\b(average|avg|typical|mean)\b.{0,25}\b(purchase|order|transaction|charge|spend|run|size|amount)\b", q):
        return "average_spend"
    # 17a) recent transactions — checked BEFORE the broad transaction-search rule so
    # "show me my recent transactions" isn't captured as a filtered search.
    if re.search(r"\b(recent|latest|last few|most recent)\b.*\b(transactions?|purchases?|charges?|buys?|spending|bought)\b", q):
        return "recent_transactions"
    # 17a2) compare two entities (tickers / categories / merchants) — NOT a period comparison
    if (re.search(r"\bcompare\b", q) or re.search(r"\bversus\b|\bvs\.?\b", q) or re.search(r"\bmore (on|at|in)\b.*\bor\b", q)) \
            and not re.search(r"\b(last|prior|previous) (month|year|quarter|week|period)\b", q):
        return "compare"
    # 17b) spending vs prior period ("did I spend more this month than last", "how does this month compare to last month")
    if (re.search(r"\b(compare|compared to|vs\.?|versus|more than|less than|than last)\b", q) and re.search(r"\bspend|spent|spending\b", q)) \
            or (re.search(r"\bthis (month|year)\b", q) and re.search(r"\b(compare|compared to|vs\.?|versus|to last|than last)\b", q)):
        return "spending_compare"
    # 17c) transaction search / filter (list or aggregate matching txns)
    if (re.search(r"\b(show|list|find|every|all (of )?my)\b.{0,30}\b(transactions?|purchases?|charges?|bought|spent)\b", q)
            or re.search(r"\b(transactions?|purchases?|charges?)\b.{0,20}\b(over|above|more than|greater than|under|below)\b", q)
            or re.search(r"\bwhat did i (buy|purchase|get)\b", q)
            or re.search(r"\b(over|above|more than|greater than)\s*\$?\s*\d", q)):
        return "transaction_search"
    # 19) category breakdown ("biggest category")
    if re.search(r"\bcategor", q):
        return "top_categories"
    # 20) spend at ONE merchant ("how much at Costco") — but not "at <age>" / DCFSA / retirement
    if spend_ctx and re.search(r"\bat\b", q) and not re.search(r"\bat \d|\bat age|\bdcfsa\b|\bretire", q):
        return "merchant_spend"
    # 21) spend on ONE category ("how much on groceries")
    if spend_ctx and re.search(r"\bon\b", q):
        return "category_spend"
    # 22) top merchant / where I spend the most
    if (superl and _MERCHANT.search(q)) or "top merchant" in q or re.search(r"\bwhere (do|did) i spend\b", q):
        return "top_merchant"
    # 23) largest single purchase / transaction
    if superl and _SPEND.search(q):
        return "largest_transactions"
    # 24) portfolio overview
    if re.search(r"\b(portfolio|invest(ed|ments?)?)\b", q):
        return "portfolio"
    # 24b) a spend question that names a category ("how much have I spent eating out")
    if spend_ctx and (_HAS_CATEGORY_HINT.search(q) or any(re.search(r"\b" + re.escape(k) + r"\b", q) for k in _CATEGORY_SYNONYMS)):
        return "category_spend"
    # 25) spending total
    if re.search(r"\b(spend|spent|spending|how much did i (spend|pay)|outflow|expenses?)\b", q):
        return "spending_total"
    # 26) bare superlative with no object ("what's the single largest?") — needs conversation context
    if superl:
        return "_ambiguous_superlative"
    return None


# Category-ish words that signal a per-category budget question (kept loose; the retriever does the
# real category match against the user's actual budget rows).
_HAS_CATEGORY_HINT = re.compile(
    r"\b(dining|food|grocer\w*|gas|fuel|shopping|travel|entertainment|health\w*|medical|utilit\w*|rent|coffee|"
    r"transport\w*|restaurants?|subscriptions?|categor\w*|eating out|takeout|kids|pets?|gifts?|insurance|clothes|"
    r"home improvement|personal care|pharmacy|internet|electric)\b")


def route(question: str, context: str = "") -> Optional[str]:
    """Pick the retriever for a question, or None for the open-ended path. A bare superlative with
    no object is resolved against recent conversation `context` (so 'what's the single largest?'
    after 'my net worth' means assets, not purchases)."""
    intent = _intent_for((question or "").lower())
    if intent == "_ambiguous_superlative":
        ctx = (context or "").lower()
        if _HOLDING.search(ctx):
            return "holdings"
        if _ASSET.search(ctx):
            return "largest_assets"
        if _SPEND.search(ctx) or _MERCHANT.search(ctx):
            return "largest_transactions"
        return None
    return intent


# ── deterministic retrievers ─────────────────────────────────────────────
def _spend_q(db):
    """Base query for real spending: money out (amount > 0), excluding transfers/cc-payments."""
    return db.query(Transaction).filter(Transaction.amount > 0, Transaction.is_transfer.is_(False))


def _refund_rows(db, start, end):
    """Refunds in the window: money back that nets against spending (the Dashboard and the weekly
    digest subtract these; Ask Tusk must agree with them)."""
    return (db.query(Transaction)
            .filter(Transaction.amount < 0, Transaction.is_refund.is_(True), Transaction.is_transfer.is_(False),
                    Transaction.date >= start, Transaction.date <= end).all())


def _refund_note(refunds: float) -> str:
    return f", after {_money(refunds)} in refunds" if refunds >= 0.005 else ""


def _result(intent, label, answer, *, rows=None, facts=None, found=True):
    return {"intent": intent, "window": label, "answer": answer,
            "rows": rows or [], "facts": facts or [], "found": found, "grounded": True}


_LOAN_PAYMENT_CATEGORY = re.compile(r"mortgage|loan|credit card payment|debt payment", re.I)
_NON_RECURRING = re.compile(r"\b(non[- ]?recurring|one[- ]?off|one[- ]?time|not recurring|non[- ]?subscription|excluding (subscriptions?|bills|recurring))\b")


def _recurring_merchants(db) -> set[str]:
    """Merchants the recurring detector considers cadenced outflows (subscriptions + bills), keyed the
    same way Transaction.display_name is — so a one-off question can exclude them."""
    try:
        from app.routers.analytics import detect_recurring
        res = detect_recurring(db)
        items = res.get("recurring") if isinstance(res, dict) else (res or [])
        return {(r.get("merchant") or "").lower() for r in (items or []) if not r.get("is_income")}
    except Exception:  # noqa: BLE001
        return set()


def largest_transactions(db, start, end, label, question: str = "", *, limit: int = 8) -> dict:
    """The biggest INDIVIDUAL purchases in the window — the answer to 'most expensive thing' or
    'top 3 expenses'. This is a single-transaction query, deliberately NOT a per-merchant aggregate.
    Mortgage/loan payments are skipped: they're obligations, not purchases, and otherwise they win
    every month."""
    q = (question or "").lower()
    m = re.search(r"\btop\s+(\d{1,2})\b", q)
    want = max(1, min(int(m.group(1)), 10)) if m else (3 if re.search(r"\btop\b", q) else 1)
    one_off = bool(_NON_RECURRING.search(q))
    skip = _recurring_merchants(db) if one_off else set()
    txns = (_spend_q(db)
            .filter(Transaction.date >= start, Transaction.date <= end)
            .order_by(Transaction.amount.desc()).limit(limit + 40 if one_off else limit + 6).all())
    txns = [t for t in txns if not _LOAN_PAYMENT_CATEGORY.search(t.display_category or "")
            and (t.display_name or "").lower() not in skip][:limit]
    rows = [{"date": t.date.isoformat(), "merchant": t.display_name,
             "amount": round(float(t.amount), 2), "category": t.display_category} for t in txns]
    what = "one-off purchase (excluding recurring bills and subscriptions)" if one_off else "single purchase"
    if not rows:
        return _result("largest_transactions", label, f"I don't see any {'one-off ' if one_off else ''}purchases {_in(label)}.",
                       found=False)
    if want > 1:
        shown = rows[:want]
        listing = "; ".join(f"{_money(r['amount'])} at {r['merchant']} ({_fmt_day(r['date'])})" for r in shown)
        ans = f"Your top {len(shown)} {'one-off ' if one_off else ''}purchases {_in(label)}: {listing}."
        return _result("largest_transactions", label, ans, rows=rows, facts=[r["amount"] for r in rows])
    top = rows[0]
    ans = (f"Your most expensive {what} {_in(label)} was {_money(top['amount'])} "
           f"at {top['merchant']} on {_fmt_day(top['date'])}.")
    if len(rows) > 1:
        ans += f" The next was {_money(rows[1]['amount'])} at {rows[1]['merchant']}."
    return _result("largest_transactions", label, ans, rows=rows, facts=[r["amount"] for r in rows])


def spending_total(db, start, end, label, question: str = "") -> dict:
    txns = (_spend_q(db).filter(Transaction.date >= start, Transaction.date <= end)
            .with_entities(Transaction.amount).all())
    if not txns:
        return _result("spending_total", label, f"I don't see any spending {_in(label)}.", found=False)
    gross = round(sum(float(a) for (a,) in txns), 2)
    refunds = round(sum(-float(t.amount) for t in _refund_rows(db, start, end)), 2)
    total = round(gross - refunds, 2)
    n = len(txns)
    ans = f"You spent about {_money(total)} across {n} purchase{'s' if n != 1 else ''} {_in(label)}{_refund_note(refunds)}."
    return _result("spending_total", label, ans,
                   rows=[{"total": total, "count": n, "refunds": refunds, "before_refunds": gross}],
                   facts=[total, n, refunds, gross])


def top_merchant(db, start, end, label, question: str = "", *, limit: int = 5) -> dict:
    txns = (_spend_q(db).filter(Transaction.date >= start, Transaction.date <= end).all())
    if not txns:
        return _result("top_merchant", label, f"I don't see any spending {_in(label)}.", found=False)
    agg: dict[str, list] = {}
    for t in txns:
        m = t.display_name or "Unknown"
        slot = agg.setdefault(m, [0.0, 0])
        slot[0] += float(t.amount); slot[1] += 1
    for t in _refund_rows(db, start, end):               # money back comes off that merchant's total
        if (t.display_name or "Unknown") in agg:
            agg[t.display_name or "Unknown"][0] += float(t.amount)
    ranked = sorted(agg.items(), key=lambda kv: -kv[1][0])[:limit]
    rows = [{"merchant": m, "total": round(v[0], 2), "count": v[1]} for m, v in ranked]
    top = rows[0]
    ans = (f"Your top merchant by total spend {_in(label)} was {top['merchant']} at "
           f"{_money(top['total'])} across {top['count']} purchase(s).")
    return _result("top_merchant", label, ans, rows=rows,
                   facts=[r["total"] for r in rows] + [r["count"] for r in rows])


def top_categories(db, start, end, label, question: str = "", *, limit: int = 6) -> dict:
    txns = (_spend_q(db).filter(Transaction.date >= start, Transaction.date <= end).all())
    if not txns:
        return _result("top_categories", label, f"I don't see any spending {_in(label)}.", found=False)
    agg: dict[str, float] = {}
    for t in txns + _refund_rows(db, start, end):        # refunds net against their category
        agg[t.display_category] = agg.get(t.display_category, 0.0) + float(t.amount)
    agg = {c: v for c, v in agg.items() if v > 0}
    if not agg:
        return _result("top_categories", label, f"I don't see any spending {_in(label)}.", found=False)
    grand = sum(agg.values()) or 1.0
    ranked = sorted(agg.items(), key=lambda kv: -kv[1])[:limit]
    rows = [{"category": c, "total": round(v, 2), "share_pct": round(100 * v / grand, 1)} for c, v in ranked]
    top = rows[0]
    ans = (f"Most of your spending {_in(label)} went to {top['category']} — {_money(top['total'])}, "
           f"about {round(top['share_pct'])}% of the total.")
    if len(rows) > 2:
        ans += f" Then {rows[1]['category']} ({_money(rows[1]['total'])}) and {rows[2]['category']} ({_money(rows[2]['total'])})."
    elif len(rows) > 1:
        ans += f" Then {rows[1]['category']} at {_money(rows[1]['total'])}."
    return _result("top_categories", label, ans, rows=rows,
                   facts=[r["total"] for r in rows] + [round(top["share_pct"])])


def net_worth(db, start, end, label, question: str = "") -> dict:
    """Net worth, TOTAL ASSETS, or total liabilities — three distinct figures from the latest
    snapshot. Critical: 'total assets' is the gross asset value, NOT the net-worth figure (which is
    assets minus liabilities)."""
    from app.models.net_worth_snapshot import NetWorthSnapshot
    snap = db.query(NetWorthSnapshot).order_by(NetWorthSnapshot.date.desc()).first()
    if not snap:
        return _result("net_worth", label, "I don't have a net-worth snapshot recorded yet.", found=False)
    asof = _fmt_day(snap.date.isoformat())
    nw = round(float(snap.net_worth or 0), 2)
    assets = round(float(snap.total_assets or 0), 2)
    liab = round(float(snap.total_liabilities or 0), 2)
    rows = [{"date": snap.date.isoformat(), "total_assets": assets, "total_liabilities": liab, "net_worth": nw}]
    q = (question or "").lower()
    if re.search(r"\bassets\b", q) and not re.search(r"\bnet ?worth\b", q):
        ans = (f"Your total assets are about {_money(assets)} as of {asof}"
               + (f", against {_money(liab)} in liabilities (net worth {_money(nw)})." if liab else "."))
        return _result("net_worth", "latest", ans, rows=rows, facts=[assets, liab, nw])
    if re.search(r"\b(liabilit|owe|debt)\b", q) and not re.search(r"\bnet ?worth\b", q):
        return _result("net_worth", "latest", f"Your total liabilities are about {_money(liab)} as of {asof}.",
                       rows=rows, facts=[liab])
    return _result("net_worth", "latest", f"Your net worth is about {_money(nw)} as of {asof}.",
                   rows=rows, facts=[nw])


def cash_balance(db, start, end, label, question: str = "") -> dict:
    """Total liquid CASH across checking / savings / money-market accounts — 'what's my cash balance',
    'how much cash do I have'. Distinct from a single named account's balance and from net worth."""
    from app.models.account import Account
    cash = [a for a in db.query(Account).all()
            if ((a.subtype or "").lower() in ("checking", "savings", "money market", "cash management", "cd")
                or (a.type or "").lower() == "depository")
            and float(a.current_balance or 0) != 0]
    if not cash:
        return _result("cash_balance", "now", "I don't see any cash, checking, or savings accounts on file.", found=False)
    total = round(sum(float(a.current_balance or 0) for a in cash), 2)
    rows = sorted(({"account": a.custom_name or a.name, "balance": round(float(a.current_balance or 0), 2),
                    "kind": a.subtype or a.type} for a in cash), key=lambda r: -r["balance"])
    ans = f"You have about {_money(total)} in cash across {len(cash)} account{'s' if len(cash) != 1 else ''}."
    if len(rows) > 1:
        ans += f" Largest: {rows[0]['account']} at {_money(rows[0]['balance'])}."
    return _result("cash_balance", "now", ans, rows=rows, facts=[total, len(cash)])


def largest_assets(db, start, end, label, question: str = "", *, limit: int = 8) -> dict:
    """The biggest single COMPONENTS of net worth — asset accounts + manual assets, ranked by value.
    Answers 'what's the largest piece of my net worth'. Liability accounts (credit/loan) are not
    positive pieces, so they're excluded. We rank at the account level (not individual holdings) so
    an investment account isn't double-counted with the positions inside it."""
    from app.models.account import Account
    pieces: list[dict] = []
    for a in db.query(Account).all():
        if (a.type or "").lower() in ("credit", "loan"):
            continue
        val = float(a.current_balance or 0)
        if val <= 0:
            continue
        pieces.append({"name": a.custom_name or a.name, "value": round(val, 2),
                       "kind": a.subtype or a.type})
    try:
        from app.models.manual_asset import ManualAsset
        for m in db.query(ManualAsset).all():
            if (m.side or "asset") != "asset":
                continue
            val = float(m.current_value or 0)
            if val > 0:
                pieces.append({"name": m.name, "value": round(val, 2), "kind": m.type})
    except Exception:  # noqa: BLE001
        pass
    if not pieces:
        return _result("largest_assets", "now", "I don't have any accounts or assets recorded yet.",
                       found=False)
    pieces.sort(key=lambda p: -p["value"])
    rows = pieces[:limit]
    top = rows[0]
    ans = f"The single largest piece of your net worth is {top['name']} at {_money(top['value'])}."
    if len(rows) > 1:
        ans += f" The next is {rows[1]['name']} at {_money(rows[1]['value'])}."
    return _result("largest_assets", "now", ans, rows=rows, facts=[p["value"] for p in rows])


def portfolio(db, start, end, label, question: str = "") -> dict:
    """Reuse the existing portfolio_status builder (already deterministic) for the value/gain."""
    try:
        from app.services import chat_prompts as cp
        hs = cp.known_horizon_ids("portfolio_status")
        hz = sorted(hs)[0] if hs else None
        b = cp.build_bundle(db, "portfolio_status", hz) if hz else None
    except Exception:  # noqa: BLE001
        b = None
    if not b or b.get("no_data"):
        return _result("portfolio", label, "I don't have portfolio holdings recorded yet.", found=False)
    val = b.get("total_portfolio_value_dollars")
    ans = f"Your portfolio is worth about {_money(val)}."
    facts = [val] if val is not None else []
    gl = b.get("unrealized_gain_loss_dollars")
    if gl is not None:
        measured = b.get("value_of_holdings_with_known_cost_dollars")
        unmeasured = b.get("value_with_no_cost_on_file_dollars") or 0
        if unmeasured > 0 and measured:
            ans += (f" Unrealized gain/loss is {_money(gl)} on the {_money(measured)} of holdings with a"
                    f" recorded cost; the other {_money(unmeasured)} has no cost on file, so its gain isn't known.")
            facts += [gl, measured, unmeasured]
        else:
            ans += f" Unrealized gain/loss on the invested portion is {_money(gl)}."
            facts.append(gl)
    return _result("portfolio", "now", ans, rows=[b], facts=facts)


# ── entity extraction (which category / merchant / account the question names) ──
_CATEGORY_SYNONYMS = {
    "groceries": "groceries", "grocery": "groceries", "dining": "dining", "restaurants": "dining",
    "restaurant": "dining", "eating out": "dining", "takeout": "dining", "take-out": "dining",
    "food": "food", "gas": "gas", "fuel": "gas", "transport": "transport", "uber": "transport", "car": "transport",
    "shopping": "shopping", "travel": "travel", "vacation": "travel", "flights": "travel",
    "entertainment": "entertainment", "movies": "entertainment", "streaming": "entertainment",
    "health": "health", "medical": "health", "doctor": "health", "pharmacy": "health",
    "utilities": "utilities", "electric": "utilities", "power bill": "utilities", "internet": "utilities",
    "rent": "rent", "mortgage": "mortgage", "subscriptions": "subscription", "coffee": "coffee",
    "kids": "kids", "pets": "pets", "gifts": "gifts", "insurance": "insurance", "clothes": "shopping",
    "home improvement": "home", "hardware": "home", "personal care": "personal care", "haircut": "personal care",
}


def _known_categories(db) -> set[str]:
    out: set[str] = set()
    for c, cc in db.query(Transaction.category, Transaction.custom_category).distinct().all():
        v = cc or c
        if v:
            out.add(v)
    return out


def _match_category(question: str, known: set[str]) -> Optional[str]:
    q = (question or "").lower()
    # exact-ish: a known category name (or a meaningful token of it) appears in the question
    best = None
    for cat in known:
        cl = cat.lower()
        toks = [t for t in re.split(r"[^a-z]+", cl) if len(t) > 3]
        if cl in q or any(t in q for t in toks):
            if best is None or len(cl) > len(best.lower()):
                best = cat
    if best:
        return best
    # synonyms → find a known category whose name contains the canonical word
    for syn, canon in sorted(_CATEGORY_SYNONYMS.items(), key=lambda kv: -len(kv[0])):
        if re.search(r"\b" + re.escape(syn) + r"\b", q):
            for cat in known:
                if canon in cat.lower():
                    return cat
            # "gas" when the ledger uses "Transportation", "dining" when it uses "Food & Dining", etc.
            for cat in known:
                if canon in _CATEGORY_FAMILIES.get(cat.lower(), ()):
                    return cat
            return canon.title()   # name it even if no exact category row matches
    return None


# Which canonical words a real category "covers" — so a synonym still lands when the ledger's own
# taxonomy folds it in (Plaid's Transportation includes fuel; Food & Dining includes groceries).
_CATEGORY_FAMILIES = {
    "transportation": ("gas", "transport"),
    "auto & transport": ("gas", "transport"),
    "gas & fuel": ("gas",),
    "food & dining": ("dining", "groceries", "food"),
    "dining": ("food",),
    "groceries": ("food",),
    "bills & utilities": ("utilities", "rent", "internet"),
    "health & medical": ("health",),
    "home": ("home", "hardware"),
    "shopping": ("shopping",),
    "entertainment": ("entertainment", "subscription"),
}


def _known_merchants(db, *, scan: int = 2000) -> list[str]:
    seen: dict[str, bool] = {}
    for t in _spend_q(db).order_by(Transaction.date.desc()).limit(scan).all():
        nm = t.display_name
        if nm:
            seen.setdefault(nm, True)
    return list(seen.keys())


def _match_merchant(question: str, names: list[str]) -> Optional[str]:
    q = (question or "").lower()
    full = None
    for n in names:                                    # pass 1: the full merchant name is in the question
        nl = (n or "").lower()
        if nl and nl in q and (full is None or len(nl) > len(full.lower())):
            full = n
    if full:
        return full
    for n in names:                                    # pass 2: a distinctive token ("costco"), whole-word
        nl = (n or "").lower()
        toks = [t for t in re.split(r"\W+", nl) if len(t) > 3]
        if toks and any(re.search(r"\b" + re.escape(t) + r"\b", q) for t in toks):
            return n
    return None


_JOIN = re.compile(r"\band\b|&|\bplus\b|,|\bor\b")
_SEG_NOISE = re.compile(r"\b(this|last|past|next|month|months|week|weeks|year|years|today|yesterday|so far|in|on|at|the|my|our|"
                        r"any|all|of|for|from|to|during|over|days?|payments?|bills?|spending|purchases?|stuff|things?|"
                        r"anything|everything|i|we|did|do|how|much|spend|spent|what|have|has|" + _MONTH_WORDS + r")\b|\d+|[?.!$]")


def _entity_in(seg: str, known: set[str], names: list[str]) -> Optional[tuple[str, str]]:
    """What one phrase names: ('category', X) or ('merchant', X), else None. A category spelled out in
    full wins over a store that merely shares a word with it; a guessed category that isn't one of
    the user's own never counts."""
    seg = (seg or "").lower()
    for c in sorted(known, key=len, reverse=True):
        if re.search(r"\b" + re.escape(c.lower()) + r"\b", seg):
            return "category", c
    m = _match_merchant(seg, names)
    if m:
        return "merchant", m
    c = _match_category(seg, known)
    return ("category", c) if c in known else None


def _entities(tail: str, known: set[str], names: list[str]) -> tuple[list[tuple[str, str]], list[str]]:
    """Every category/merchant named in a phrase like 'groceries and Mega Mart', in order, plus the
    pieces that named nothing recognisable (so the caller can refuse rather than guess)."""
    found: list[tuple[str, str]] = []
    unknown: list[str] = []
    for seg in _JOIN.split(tail or ""):
        if not _SEG_NOISE.sub(" ", seg).strip(" -'"):
            continue                                  # only a time phrase / filler — nothing named
        ent = _entity_in(seg, known, names)
        if ent is None:
            unknown.append(_SEG_NOISE.sub(" ", seg).strip(" -'") or seg.strip())
        elif ent not in found:
            found.append(ent)
    return found, unknown


def _lines_for(db, start, end, ent: tuple[str, str]) -> tuple[float, int]:
    """(net spend, purchase count) for one category or merchant in the window, refunds netted."""
    kind, name = ent
    hit = (lambda t: (t.display_category or "").lower() == name.lower()) if kind == "category" \
        else (lambda t: t.display_name == name)
    buys = [t for t in _spend_q(db).filter(Transaction.date >= start, Transaction.date <= end).all() if hit(t)]
    back = sum(-float(t.amount) for t in _refund_rows(db, start, end) if hit(t))
    return round(sum(float(t.amount) for t in buys) - back, 2), len(buys)


def _several(db, question: str, known: set[str], *, start=None, end=None, label: str = "") -> Optional[dict]:
    """'How much at Grocer Mart and Mega Mart' / 'on groceries and dining' — two or more things named
    with a joining word. Answers for all of them together, each one named, instead of silently
    answering about the first. None when the question names fewer than two."""
    q = (question or "").lower()
    if start is None or not _JOIN.search(q):
        return None
    m = re.search(r"\b(?:on|at|from|for)\b(.*)$", q)
    found, _unknown = _entities(m.group(1) if m else q, known, _known_merchants(db))
    if len(found) < 2:
        return None
    parts = [(ent, *_lines_for(db, start, end, ent)) for ent in found]
    total = round(sum(v for _, v, _ in parts), 2)
    if not any(n for _, _, n in parts):
        names = " or ".join(e[1] for e, _, _ in parts)
        return _result("category_spend", label, f"I don't see any spending on {names} {_in(label)}.", found=False)
    detail = ", ".join(f"{_money(v)} {'on' if e[0] == 'category' else 'at'} {e[1]}" for e, v, _ in parts)
    intent = "merchant_spend" if all(e[0] == "merchant" for e, _, _ in parts) else "category_spend"
    return _result(intent, label, f"Together that's about {_money(total)} {_in(label)}: {detail}.",
                   rows=[{e[0]: e[1], "total": v, "count": n} for e, v, n in parts],
                   facts=[total] + [v for _, v, _ in parts] + [n for _, _, n in parts])


def spending_excluding(db, start, end, label, question: str = "") -> dict:
    """Spending with something left out — 'how much did I spend besides groceries', 'spending this
    month not counting the mortgage'. Total minus the named categories/merchants, both shown."""
    q = (question or "").lower()
    m = _EXCLUDE.search(q)
    found, unknown = _entities(q[m.end():] if m else "", _known_categories(db), _known_merchants(db))
    if unknown or not found:
        what = f"“{unknown[0]}”" if unknown else "what to leave out"
        return _result("spending_excluding", label,
                       f"I couldn't match {what} to one of your categories or stores, so I can't leave it out. "
                       "Try the name as it appears in Transactions.", found=False)
    # "on groceries besides Costco": the part before the exclusion narrows what is being added up.
    head = re.search(r"\b(?:on|at|for)\b(.*)$", q[:m.start()]) if m else None
    scope = _entity_in(head.group(1), _known_categories(db), _known_merchants(db)) if head else None
    if scope and scope not in found:
        return _excluding_within(db, start, end, label, scope, found)
    buys = _spend_q(db).filter(Transaction.date >= start, Transaction.date <= end).with_entities(Transaction.amount).all()
    if not buys:
        return _result("spending_excluding", label, f"I don't see any spending {_in(label)}.", found=False)
    everything = round(sum(float(a) for (a,) in buys) - sum(-float(t.amount) for t in _refund_rows(db, start, end)), 2)
    parts = [(ent, _lines_for(db, start, end, ent)[0]) for ent in found]
    left_out = round(sum(v for _, v in parts), 2)
    rest = round(everything - left_out, 2)
    names = " and ".join(e[1] for e, _ in parts)
    if left_out == 0:
        ans = f"You spent about {_money(everything)} {_in(label)}, and none of it was {names}."
    else:
        detail = ", ".join(f"{e[1]} was {_money(v)}" for e, v in parts)
        ans = (f"Leaving out {names}, you spent about {_money(rest)} {_in(label)}. "
               f"Everything together was {_money(everything)}; {detail}.")
    return _result("spending_excluding", label, ans,
                   rows=[{"excluding": names, "total": rest, "everything": everything, "left_out": left_out}],
                   facts=[rest, everything, left_out] + [v for _, v in parts])


def _hit(ent: tuple[str, str]):
    kind, name = ent
    return (lambda t: (t.display_category or "").lower() == name.lower()) if kind == "category" \
        else (lambda t: t.display_name == name)


def _excluding_within(db, start, end, label, scope: tuple[str, str], found: list) -> dict:
    """'Groceries besides Costco': one category or store, less the part of it that is also one of
    the things to leave out. Refunds netted, like every other spending total."""
    inside = _hit(scope)
    rows = [(t, float(t.amount)) for t in _spend_q(db).filter(Transaction.date >= start, Transaction.date <= end).all()
            if inside(t)]
    rows += [(t, float(t.amount)) for t in _refund_rows(db, start, end) if inside(t)]     # refunds are negative
    word = "on" if scope[0] == "category" else "at"
    if not rows:
        return _result("spending_excluding", label, f"I don't see any spending {word} {scope[1]} {_in(label)}.", found=False)
    whole = round(sum(a for _, a in rows), 2)
    parts = [(ent, round(sum(a for t, a in rows if _hit(ent)(t)), 2)) for ent in found]
    left_out = round(sum(a for t, a in rows if any(_hit(ent)(t) for ent in found)), 2)
    rest = round(whole - left_out, 2)
    names = " and ".join(e[1] for e, _ in parts)
    if left_out == 0:
        ans = f"You spent about {_money(whole)} {word} {scope[1]} {_in(label)}, and none of it was {names}."
    else:
        detail = ", ".join(f"{e[1]} was {_money(v)}" for e, v in parts)
        ans = (f"Leaving out {names}, you spent about {_money(rest)} {word} {scope[1]} {_in(label)}. "
               f"All of {scope[1]} was {_money(whole)}; {detail} of that.")
    return _result("spending_excluding", label, ans,
                   rows=[{"within": scope[1], "excluding": names, "total": rest, "everything": whole, "left_out": left_out}],
                   facts=[rest, whole, left_out] + [v for _, v in parts])


def unsupported_exclusion(db, start, end, label, question: str = "") -> dict:
    """A 'besides / excluding / other than' question about something other than a spending total.
    Says it can't leave things out there — never answers about the excluded thing instead."""
    return _result("unsupported_exclusion", label,
                   "I can't leave things out of that kind of question yet, and I'd rather say so than answer about "
                   "the wrong thing. I can do it for spending totals: try “how much did I spend this month "
                   "excluding groceries”.", found=False)


def category_spend(db, start, end, label, question: str = "") -> dict:
    """Spend in ONE category over the window — 'how much did I spend on groceries this month'."""
    q0 = (question or "").lower()
    known = _known_categories(db)
    several = _several(db, question, known, start=start, end=end, label=label)
    if several:
        return several
    cat = _match_category(question, known)
    # "food" with separate Groceries + Dining categories → answer for both together.
    if re.search(r"\bfood\b", q0) and not any("food" in k.lower() for k in known):
        fam = [k for k in known if re.search(r"grocer|dining|restaurant", k, re.I)]
        if fam:
            txns = (_spend_q(db).filter(Transaction.date >= start, Transaction.date <= end).all())
            txns = [t for t in txns if t.display_category in fam]
            total = round(sum(float(t.amount) for t in txns), 2)
            if txns:
                parts = {}
                for t in txns:
                    parts[t.display_category] = round(parts.get(t.display_category, 0.0) + float(t.amount), 2)
                detail = ", ".join(f"{k} {_money(v)}" for k, v in sorted(parts.items(), key=lambda kv: -kv[1]))
                return _result("category_spend", label,
                               f"You spent about {_money(total)} on food {_in(label)} — {detail}.",
                               rows=[{"category": k, "total": v} for k, v in parts.items()],
                               facts=[total] + list(parts.values()))
    if not cat:
        # "how much do I spend on coffee" — coffee isn't a category, but it IS a merchant token.
        if _match_merchant(question, _known_merchants(db)):
            return merchant_spend(db, start, end, label, question)
        guess = re.search(r"\b(?:on|for)\s+([a-z0-9][a-z0-9 &'.-]{1,30}?)(?:\s+(?:this|last|in|over|during|yesterday|today|a month|per month)\b|[?.!]|$)", q0)
        who = guess.group(1).strip() if guess else None
        if who and who not in ("it", "that", "things", "stuff", "everything"):
            return _result("category_spend", label,
                           f"I don't see any spending on {who} {_in(label)} — no matching category or merchant in your transactions.",
                           found=False)
        return _result("category_spend", label,
                       "I couldn't tell which category you meant — try the exact name from your Categories tab.",
                       found=False)
    # display_category is a Python property (custom_category or category or
    # "Uncategorized"), so express the same precedence in SQL instead of
    # loading every spend row in the window and filtering in a loop.
    # nullif('') mirrors Python `or`, which also skips EMPTY strings — plain
    # coalesce would stop at a '' custom_category and mismatch the property.
    cat_l = cat.lower()
    txns = (
        _spend_q(db)
        .filter(Transaction.date >= start, Transaction.date <= end)
        .filter(func.lower(func.coalesce(func.nullif(Transaction.custom_category, ""),
                                         func.nullif(Transaction.category, ""),
                                         "Uncategorized")) == cat_l)
        .all()
    )
    gross = round(sum(float(t.amount) for t in txns), 2)
    n = len(txns)
    if n == 0:
        if _match_merchant(question, _known_merchants(db)):
            return merchant_spend(db, start, end, label, question)
        return _result("category_spend", label, f"I don't see any {cat} spending {_in(label)}.", found=False)
    refunds = round(sum(-float(t.amount) for t in _refund_rows(db, start, end)
                        if (t.display_category or "").lower() == cat_l), 2)
    total = round(gross - refunds, 2)
    ans = f"You spent about {_money(total)} on {cat} {_in(label)} across {n} purchase{'s' if n != 1 else ''}{_refund_note(refunds)}."
    return _result("category_spend", label, ans,
                   rows=[{"category": cat, "total": total, "count": n, "refunds": refunds}],
                   facts=[total, n, refunds, gross])


def merchant_spend(db, start, end, label, question: str = "") -> dict:
    """Spend at ONE merchant over the window — 'how much did I spend at Costco'."""
    q = (question or "").lower()
    several = _several(db, question, _known_categories(db), start=start, end=end, label=label)
    if several:
        return several
    m = _match_merchant(question, _known_merchants(db))
    if not m and _match_category(question, _known_categories(db)):
        return category_spend(db, start, end, label, question)   # "at restaurants" is a category, not a store
    if not m:
        guess = re.search(r"\b(?:at|from|to)\s+([a-z0-9][a-z0-9 &'.-]{1,40}?)(?:\s+(?:this|last|in|over|during|yesterday|today)\b|[?.!]|$)", q)
        who = guess.group(1).strip().title() if guess else None
        msg = (f"I don't see any charges from {who} in your synced transactions."
               if who else "I couldn't tell which merchant you meant — try the name as it appears in Transactions.")
        return _result("merchant_spend", label, msg, found=False)
    if re.search(r"\b(last time|most recent(ly)?|latest|last visit|last trip)\b", q):
        recent = [t for t in _spend_q(db).order_by(Transaction.date.desc(), Transaction.id.desc()).limit(2000).all()
                  if t.display_name == m]
        if not recent:
            return _result("merchant_spend", "most recent", f"I don't see any charges at {m}.", found=False)
        last = recent[0]
        amt = round(float(last.amount), 2)
        return _result("merchant_spend", "most recent",
                       f"Last time at {m} you spent {_money(amt)}, on {_fmt_day(last.date.isoformat())}.",
                       rows=[{"date": last.date.isoformat(), "merchant": m, "amount": amt}], facts=[amt])
    txns = [t for t in _spend_q(db).filter(Transaction.date >= start, Transaction.date <= end).all()
            if t.display_name == m]
    gross = round(sum(float(t.amount) for t in txns), 2)
    n = len(txns)
    if n == 0:
        return _result("merchant_spend", label, f"I don't see any spending at {m} {_in(label)}.", found=False)
    refunds = round(sum(-float(t.amount) for t in _refund_rows(db, start, end) if t.display_name == m), 2)
    total = round(gross - refunds, 2)
    avg = round(gross / n, 2)
    if re.search(r"\b(how often|how many times|how frequently|visits?)\b", q):
        days = max((end - start).days, 1)
        per_week = round(n / (days / 7), 1)
        ans = (f"{n} time{'s' if n != 1 else ''} at {m} {_in(label)} — about {per_week} a week, "
               f"{_money(total)} in total ({_money(avg)} a visit).")
        return _result("merchant_spend", label, ans, rows=[{"merchant": m, "count": n, "total": total, "per_week": per_week}],
                       facts=[n, per_week, total, avg])
    ans = f"You spent about {_money(total)} at {m} {_in(label)} across {n} purchase{'s' if n != 1 else ''}{_refund_note(refunds)}"
    ans += f" — about {_money(avg)} each." if n > 1 else "."
    return _result("merchant_spend", label, ans,
                   rows=[{"merchant": m, "total": total, "count": n, "refunds": refunds}],
                   facts=[total, n, avg, refunds, gross])


def recent_transactions(db, start, end, label, question: str = "", *, limit: int = 8) -> dict:
    """The most recent purchases (by date) — 'what are my recent transactions'."""
    m = _match_merchant(question, _known_merchants(db))
    cat = None if m else _match_category(question, _known_categories(db))
    base = _spend_q(db).order_by(Transaction.date.desc(), Transaction.id.desc())
    if m or cat:
        pool = base.limit(3000).all()
        pool = [t for t in pool if (t.display_name == m if m else (t.display_category or "").lower() == cat.lower())]
        txns = pool[:limit]
    else:
        txns = base.limit(limit).all()
    rows = [{"date": t.date.isoformat(), "merchant": t.display_name,
             "amount": round(float(t.amount), 2), "category": t.display_category} for t in txns]
    scope = f" at {m}" if m else f" in {cat}" if cat else ""
    if not rows:
        return _result("recent_transactions", "recent", f"I don't see any recent purchases{scope}.", found=False)
    lead = ", ".join(f"{_money(r['amount'])}{'' if m else ' at ' + r['merchant']} ({_fmt_day(r['date'])})" for r in rows[:3])
    ans = f"Your most recent purchases{scope}: {lead}."
    return _result("recent_transactions", "recent", ans, rows=rows, facts=[r["amount"] for r in rows])


def income_total(db, start, end, label, question: str = "") -> dict:
    """Deposits (money in, non-transfer) over the window — 'how much did I make/earn'."""
    rows = (db.query(Transaction)
            .filter(Transaction.amount < 0, Transaction.is_transfer.is_(False), Transaction.is_refund.is_(False),
                    Transaction.date >= start, Transaction.date <= end)
            .with_entities(Transaction.amount).all())
    if not rows:
        return _result("income_total", label, f"I don't see any deposits {_in(label)}.", found=False)
    total = round(sum(-float(a) for (a,) in rows), 2)
    n = len(rows)
    ans = (f"About {_money(total)} came in {_in(label)} across {n} deposit{'s' if n != 1 else ''}. "
           "That's bank-visible income only — pre-tax 401(k) isn't included.")
    return _result("income_total", label, ans,
                   rows=[{"total": total, "count": n}], facts=[total, n])


def cash_flow(db, start, end, label, question: str = "") -> dict:
    """In vs out over the window — 'what's my net cash flow this month'."""
    out_rows = (_spend_q(db).filter(Transaction.date >= start, Transaction.date <= end)
                .with_entities(Transaction.amount).all())
    in_rows = (db.query(Transaction)
               .filter(Transaction.amount < 0, Transaction.is_transfer.is_(False), Transaction.is_refund.is_(False),
                       Transaction.date >= start, Transaction.date <= end)
               .with_entities(Transaction.amount).all())
    outflow = round(sum(float(a) for (a,) in out_rows), 2)
    inflow = round(sum(-float(a) for (a,) in in_rows), 2)
    if not out_rows and not in_rows:
        return _result("cash_flow", label, f"I don't see any activity {_in(label)}.", found=False)
    net = round(inflow - outflow, 2)
    lead = _in(label)
    lead = lead[0].upper() + lead[1:]
    ans = (f"{lead}, about {_money(inflow)} came in and {_money(outflow)} went out — "
           f"net {'+' if net >= 0 else '-'}{_money(abs(net))}"
           f"{', so you saved money' if net > 0 else ', so you spent more than came in' if net < 0 else ''}.")
    return _result("cash_flow", label, ans,
                   rows=[{"inflow": inflow, "outflow": outflow, "net": net}],
                   facts=[inflow, outflow, abs(net)])


_ACCT_TYPEWORDS = ("checking", "savings", "brokerage", "credit", "money market", "401k", "roth",
                   "ira", "hsa", "cash management", "cd", "loan", "mortgage")
_ACCT_QUALIFIERS = ("personal", "business", "joint", "primary", "main", "everyday", "shared",
                    "emergency", "kids", "household")


def account_balance(db, start, end, label, question: str = "") -> dict:
    """Balance of ONE named account — 'what's in my personal checking', 'my brokerage balance'.
    Matches by overlap of the account's name/subtype/type tokens (and qualifiers like 'personal')
    with the question, so it resolves the right account even with several of the same type."""
    from app.models.account import Account
    accts = db.query(Account).all()
    if not accts:
        return _result("account_balance", "now", "I don't see any accounts on file.", found=False)
    q = (question or "").lower()

    def score(a) -> int:
        blob = " ".join([a.custom_name or "", a.name or "", a.subtype or "", a.type or ""]).lower()
        toks = {t for t in re.split(r"[^a-z0-9]+", blob) if len(t) > 2}
        s = sum(1 for t in toks if re.search(r"\b" + re.escape(t) + r"\b", q))
        for kw in _ACCT_TYPEWORDS:
            if kw.replace(" ", "") in blob.replace(" ", "") and kw.replace(" ", "") in q.replace(" ", ""):
                s += 1
        for ql in _ACCT_QUALIFIERS:        # 'personal'/'business'/'joint' are strong disambiguators
            if ql in blob and ql in q:
                s += 2
        return s

    # Ties go to an open account — 'personal checking' should mean the one still in use.
    ranked = sorted(accts, key=lambda a: (score(a), a.status != "closed"), reverse=True)
    if score(ranked[0]) <= 0:
        return _result("account_balance", "now",
                       "Which account? Name it (e.g. 'checking', 'brokerage') and I'll pull the balance.",
                       found=False)
    a = ranked[0]
    val = round(float(a.current_balance or 0), 2)
    if a.status == "closed":
        when = f" on {a.closed_at:%b} {a.closed_at.day}, {a.closed_at.year}" if a.closed_at else ""
        return _result("account_balance", "now",
                       f"Your {a.custom_name or a.name} was closed{when}, so it no longer holds a balance. "
                       "Its past transactions are still in your history.",
                       rows=[{"account": a.custom_name or a.name, "balance": 0.0, "kind": a.subtype or a.type,
                              "status": "closed"}],
                       facts=[0.0])
    return _result("account_balance", "now", f"Your {a.custom_name or a.name} balance is {_money(val)}.",
                   rows=[{"account": a.custom_name or a.name, "balance": val, "kind": a.subtype or a.type}],
                   facts=[val])


def accounts_overview(db, start, end, label, question: str = "") -> dict:
    """Assets vs liabilities across accounts + how many — 'what accounts do I have / how much debt'."""
    from app.models.account import Account
    accts = [a for a in db.query(Account).all() if a.status != "closed"]
    if not accts:
        return _result("accounts_overview", "now", "I don't have any accounts recorded yet.", found=False)
    assets = round(sum(float(a.current_balance or 0) for a in accts
                       if (a.type or "").lower() not in ("credit", "loan") and float(a.current_balance or 0) > 0), 2)
    liab = round(sum(float(a.current_balance or 0) for a in accts
                     if (a.type or "").lower() in ("credit", "loan")), 2)
    rows = sorted(({"account": a.custom_name or a.name, "balance": round(float(a.current_balance or 0), 2),
                    "kind": a.subtype or a.type} for a in accts), key=lambda r: -abs(r["balance"]))[:10]
    pos = [a for a in accts if (a.type or "").lower() not in ("credit", "loan")]
    neg = [a for a in accts if (a.type or "").lower() in ("credit", "loan")]
    fmt = lambda a: f"{a.custom_name or a.name} {_money(round(float(a.current_balance or 0), 2))}"  # noqa: E731
    pos_s = ", ".join(fmt(a) for a in sorted(pos, key=lambda a: -float(a.current_balance or 0))[:5])
    neg_s = ", ".join(fmt(a) for a in sorted(neg, key=lambda a: -float(a.current_balance or 0))[:4])
    ans = f"You have {len(accts)} accounts. Assets: {pos_s}" + (f" ({_money(assets)} total)" if len(pos) > 1 else "") + "."
    if neg:
        ans += f" Owed: {neg_s}" + (f" ({_money(liab)} total)" if len(neg) > 1 else "") + "."
    return _result("accounts_overview", "now", ans, rows=rows,
                   facts=[assets, liab, len(accts)] + [round(float(a.current_balance or 0), 2) for a in accts])


# ── reuse of existing deterministic builders (chat_prompts) ──────────────
def _reuse_bundle(db, pid: str):
    from app.services import chat_prompts as cp
    try:
        hs = cp.known_horizon_ids(pid)
        hz = sorted(hs)[0] if hs else None
        return cp.build_bundle(db, pid, hz, today=_now()) if hz else None
    except Exception:  # noqa: BLE001
        return None


def net_worth_change(db, start, end, label, question: str = "") -> dict:
    """How net worth moved — over the window the question names ('this year', 'last month', 'since
    March') or the default recent horizon."""
    q = (question or "").lower()
    if re.search(r"\b(this|last|past)\s+(year|month|quarter|week|\d+\s+(days|months|weeks))\b|\bytd\b|\bsince\b|\byear to date\b", q):
        from app.models.net_worth_snapshot import NetWorthSnapshot
        first = (db.query(NetWorthSnapshot).filter(NetWorthSnapshot.date >= start)
                 .order_by(NetWorthSnapshot.date.asc()).first())
        last = (db.query(NetWorthSnapshot).filter(NetWorthSnapshot.date <= end)
                .order_by(NetWorthSnapshot.date.desc()).first())
        if first and last and first.date < last.date:
            chg = round(float(last.net_worth) - float(first.net_worth), 2)
            pct = round(100 * chg / float(first.net_worth), 1) if first.net_worth else None
            ans = (f"Your net worth is {_money(last.net_worth)}, {'up' if chg >= 0 else 'down'} {_money(abs(chg))}"
                   f"{f' ({abs(pct)}%)' if pct is not None else ''} {_in(label)} — from {_money(first.net_worth)} on "
                   f"{_fmt_day(first.date.isoformat())}.")
            return _result("net_worth_change", label, ans,
                           rows=[{"from_date": first.date.isoformat(), "from": round(float(first.net_worth), 2),
                                  "to_date": last.date.isoformat(), "to": round(float(last.net_worth), 2),
                                  "change": chg, "change_pct": pct}],
                           facts=[round(float(last.net_worth), 2), abs(chg), round(float(first.net_worth), 2)]
                                 + ([abs(pct)] if pct is not None else []))
    b = _reuse_bundle(db, "net_worth_change")
    if not b or b.get("no_data"):
        return _result("net_worth_change", label, "I don't have enough net-worth history recorded yet.", found=False)
    latest = b.get("latest_net_worth_dollars")
    chg = b.get("change_dollars")
    lbl = b.get("horizon_label", "recently")
    ans = f"Your net worth is {_money(latest)}"
    facts = [latest] if latest is not None else []
    if chg is not None and not b.get("baseline_truncated"):
        ans += f", {'up' if chg >= 0 else 'down'} {_money(abs(chg))} {lbl}"
        facts.append(abs(chg))
    ans += "."
    rows = [{k: b.get(k) for k in ("latest_net_worth_dollars", "change_dollars", "change_percent", "horizon_label")}]
    return _result("net_worth_change", lbl, ans, rows=rows, facts=facts)


def upcoming_bills(db, start, end, label, question: str = "") -> dict:
    """Upcoming mortgage + credit-card due dates — 'what bills are due', 'when is the mortgage due'.
    Lists each bill with its date; a named bill ('mortgage', 'card', an account name) filters."""
    from app.routers.bills import collect_upcoming_bills
    q = (question or "").lower()
    try:
        bills = collect_upcoming_bills(db, days_ahead=45, include_overdue=True, today=_now())
    except Exception:  # noqa: BLE001
        bills = []
    if not bills:
        return _result("upcoming_bills", "the next 45 days",
                       "No mortgage or credit-card bills with due-date data are scheduled. "
                       "(Manual liabilities aren't tracked here.)", found=False)
    want = None
    if re.search(r"\bmortgage|home loan|house payment\b", q):
        want = [b for b in bills if b.kind == "mortgage"]
    elif re.search(r"\b(credit )?card\b", q):
        want = [b for b in bills if b.kind == "credit_card"]
    else:
        named = [b for b in bills if any(t in q for t in re.split(r"\W+", (b.account_name or "").lower()) if len(t) > 3)]
        if named:
            want = named
    if want is not None and not want:
        return _result("upcoming_bills", "the next 45 days", "I don't see a due date on file for that one.", found=False)
    sel = want or bills
    # "what's due this week / by Friday / this month" → only bills inside that horizon
    if re.search(r"\b(this|next) week\b|\bnext (7|seven) days\b", q):
        sel = [b for b in sel if b.days_until <= 7]
        if not sel:
            return _result("upcoming_bills", "this week", "Nothing is due in the next 7 days.", rows=[], facts=[])
    elif re.search(r"\bthis month\b", q):
        today = _now()
        eom = (today.replace(day=28) + timedelta(days=4)).replace(day=1) - timedelta(days=1)
        sel = [b for b in sel if b.due_date <= eom]
        if not sel:
            return _result("upcoming_bills", "this month", "Nothing else is due this month.", rows=[], facts=[])
    if re.search(r"\b(biggest|largest|most expensive)\b", q):
        sel = sorted([b for b in sel if b.amount is not None], key=lambda b: -float(b.amount))[:1] or sel[:1]
    rows = [{"name": b.account_name, "kind": b.kind, "due_date": b.due_date.isoformat(), "days_until": b.days_until,
             "amount": b.amount, "minimum": b.minimum} for b in sel]

    def _when(b):
        if b.days_until < 0:
            return f"{-b.days_until} day{'s' if b.days_until != -1 else ''} overdue"
        if b.days_until == 0:
            return "due today"
        return f"due {_fmt_day(b.due_date.isoformat())} (in {b.days_until} day{'s' if b.days_until != 1 else ''})"

    def _amt(b):
        if b.amount is None:
            return "amount unknown"
        extra = f", minimum {_money(b.minimum)}" if b.minimum and b.kind == "credit_card" and b.minimum < b.amount else ""
        return f"{_money(b.amount)}{extra}"

    facts = [x for b in sel for x in (b.amount, b.minimum, abs(b.days_until)) if x is not None]
    if len(sel) == 1:
        b = sel[0]
        return _result("upcoming_bills", "the next 45 days", f"{b.account_name}: {_amt(b)}, {_when(b)}.", rows=rows, facts=facts)
    tot = round(sum(float(b.amount or 0) for b in sel), 2)
    listing = "; ".join(f"{b.account_name} {_amt(b)} {_when(b)}" for b in sel[:5])
    ans = f"{len(sel)} bills coming up totaling {_money(tot)}: {listing}."
    return _result("upcoming_bills", "the next 45 days", ans, rows=rows, facts=facts + [tot, len(sel)])


def budget_status(db, start, end, label, question: str = "") -> dict:
    # "how much do I have left across all budgets" → total limits − total spent (dollars, not a count)
    if re.search(r"\b(left|remaining)\b", (question or "").lower()):
        from datetime import date as _date
        from app.models.budget import Budget
        today = _now()
        bud = db.query(Budget).filter_by(month=today.month, year=today.year).first()
        if bud and bud.categories:
            cats = {c.category.lower() for c in bud.categories}
            total_limit = round(sum(float(c.limit_amount or 0) for c in bud.categories), 2)
            spent = round(sum(float(t.amount) for t in
                              _spend_q(db).filter(Transaction.date >= today.replace(day=1), Transaction.date <= today).all()
                              if (t.display_category or "").lower() in cats), 2)
            rem = round(total_limit - spent, 2)
            return _result("budget_status", "this month",
                           f"Across your budgets you've spent {_money(spent)} of {_money(total_limit)} — "
                           f"{_money(abs(rem))} {'left' if rem >= 0 else 'over'}.",
                           rows=[{"total_limit": total_limit, "spent": spent, "remaining": rem}],
                           facts=[spent, total_limit, abs(rem)])
    b = _reuse_bundle(db, "overspending")
    if not b:
        return _result("budget_status", label, "I don't have budgets set up to check.", found=False)
    if b.get("no_data") and b.get("reason"):
        return _result("budget_status", label, b["reason"], found=False)
    if b.get("nothing_to_flag"):
        cnt = b.get("budget_categories_count")
        return _result("budget_status", "this month",
                       f"All {cnt} budget categories are on track this month — nothing over.",
                       rows=[{"on_track": cnt}], facts=[cnt] if cnt is not None else [])
    over = b.get("categories_over_count")
    tot = b.get("total_over_dollars")
    worst = (b.get("categories_over_budget") or [{}])[0]
    ans = f"{over} category(ies) over budget this month, {_money(tot)} over in total."
    facts = [tot] if tot is not None else []
    if worst.get("category"):
        ans += f" Worst: {worst['category']} by {_money(worst.get('over_dollars'))}."
        if worst.get("over_dollars") is not None:
            facts.append(worst["over_dollars"])
    return _result("budget_status", "this month", ans,
                   rows=b.get("categories_over_budget") or [], facts=facts)


# ── investments at the holding level (rich: per-ticker, movers, allocation, gain/loss) ──
def _held(db) -> list[dict]:
    from app.models.holding import Holding
    from app.models.security import Security
    rows: list[dict] = []
    for h, s in (db.query(Holding, Security)
                 .join(Security, Holding.plaid_security_id == Security.plaid_security_id).all()):
        if s and s.is_cash_equivalent:
            continue
        val = round(float(h.institution_value or 0), 2)
        cost = round(float(h.cost_basis), 2) if h.cost_basis is not None else None
        gain = round(val - cost, 2) if cost is not None else None
        gain_pct = round((val / cost - 1) * 100, 1) if cost else None
        rows.append({"ticker": (s.ticker_symbol or s.name or "?"), "name": s.name, "type": s.type or "other",
                     "value": val, "cost": cost, "gain": gain, "gain_pct": gain_pct,
                     "shares": round(float(h.quantity or 0), 4)})
    return rows


def _names_held_security(db, question: str) -> bool:
    """Does the question name a security the user holds (ticker, full name, or a distinctive name
    token like 'apple')? Used only as a last-resort routing fallback for bare-ticker questions."""
    q = (question or "").lower()
    for r in _held(db):
        t = (r["ticker"] or "").lower()
        nm = (r["name"] or "").lower()
        if (t and re.search(r"\b" + re.escape(t) + r"\b", q)) or (nm and nm in q) \
                or (nm and any(re.search(r"\b" + re.escape(tok) + r"\b", q) for tok in nm.split() if len(tok) >= 4)):
            return True
    return False


def holdings(db, start, end, label, question: str = "") -> dict:
    """Investments at the holding level — one ticker, best/worst mover, largest position, total
    gain/loss, allocation, or count. Answers the follow-ups 'how's my NVDA', 'best performer',
    'biggest holding', 'how much have I gained', 'how much is in ETFs'."""
    rows = _held(db)
    if not rows:
        return _result("holdings", "now", "I don't see any investment holdings recorded yet.", found=False)
    q = (question or "").lower()
    total_val = round(sum(r["value"] for r in rows), 2)

    named = None
    for r in rows:
        t = (r["ticker"] or "").lower()
        nm = (r["name"] or "").lower()
        if (t and re.search(r"\b" + re.escape(t) + r"\b", q)) or (nm and nm in q) \
                or (nm and any(tok in q for tok in nm.split() if len(tok) > 3)):
            named = r
            break
    if named:
        a = f"Your {named['ticker']} position is worth {_money(named['value'])} ({named['shares']:g} shares)"
        facts = [named["value"], named["shares"]]
        if named["gain"] is not None:
            a += f", {'up' if named['gain'] >= 0 else 'down'} {_money(abs(named['gain']))}" + \
                 (f" ({named['gain_pct']}%)" if named["gain_pct"] is not None else "")
            facts.append(abs(named["gain"]))
        return _result("holdings", "now", a + ".", rows=[named], facts=facts)

    withpct = [r for r in rows if r["gain_pct"] is not None]
    if re.search(r"\b(best|top)\b.*\b(perform|mover|gainer|winner)\b|\bbiggest (gain|winner)\b", q) and withpct:
        top = max(withpct, key=lambda r: r["gain_pct"])
        return _result("holdings", "now",
                       f"Your best performer is {top['ticker']}, up {top['gain_pct']}% ({_money(top['gain'])}).",
                       rows=[top], facts=[abs(top["gain"])])
    if re.search(r"\b(worst|biggest los(er|s)|down the most)\b", q) and withpct:
        bot = min(withpct, key=lambda r: r["gain_pct"])
        word = f"down {abs(bot['gain_pct'])}%" if bot["gain_pct"] < 0 else f"up {bot['gain_pct']}%"
        return _result("holdings", "now",
                       f"Your worst performer is {bot['ticker']}, {word} ({_money(bot['gain'])}).",
                       rows=[bot], facts=[abs(bot["gain"])])
    if re.search(r"\b(biggest|largest|top|most)\b", q) and re.search(r"\b(holding|position|stock|share|invest|own)\b", q):
        top = max(rows, key=lambda r: r["value"])
        pct = round(top["value"] / total_val * 100, 1) if total_val else 0
        return _result("holdings", "now",
                       f"Your largest holding is {top['ticker']} at {_money(top['value'])} — about {pct}% of your {_money(total_val)} portfolio.",
                       rows=sorted(rows, key=lambda r: -r["value"])[:10], facts=[top["value"], total_val])
    if re.search(r"\bcost basis\b", q):
        wc = [r for r in rows if r["cost"] is not None]
        tc = round(sum(r["cost"] for r in wc), 2)
        return _result("holdings", "now", f"Your total cost basis is about {_money(tc)} across {len(wc)} positions.",
                       rows=sorted(wc, key=lambda r: -(r["cost"] or 0))[:10], facts=[tc, len(wc)])
    if re.search(r"\b(gain|loss|gained|lost|up or down|return|made|how am i doing|profit|unrealized)\b", q):
        wc = [r for r in rows if r["gain"] is not None]
        tg = round(sum(r["gain"] for r in wc), 2)
        return _result("holdings", "now",
                       f"Across your holdings you're {'up' if tg >= 0 else 'down'} about {_money(abs(tg))} unrealized.",
                       rows=sorted(wc, key=lambda r: -(r["gain"] or 0))[:10], facts=[abs(tg)])
    if re.search(r"\b(allocat|how much (in|is in)|breakdown|mix|exposure)\b", q):
        agg: dict[str, float] = {}
        for r in rows:
            agg[r["type"]] = agg.get(r["type"], 0.0) + r["value"]
        ranked = sorted(agg.items(), key=lambda kv: -kv[1])
        top = ranked[0]
        pct = round(top[1] / total_val * 100, 1) if total_val else 0
        return _result("holdings", "now",
                       f"Your biggest allocation is {top[0]} at {_money(round(top[1], 2))} ({pct}% of {_money(total_val)}).",
                       rows=[{"type": k, "value": round(v, 2)} for k, v in ranked], facts=[round(top[1], 2), total_val])
    if re.search(r"\bhow many (holdings|positions|stocks|shares)\b", q):
        return _result("holdings", "now", f"You hold {len(rows)} positions worth {_money(total_val)} in total.",
                       rows=sorted(rows, key=lambda r: -r["value"])[:10], facts=[len(rows), total_val])
    # default
    top = max(rows, key=lambda r: r["value"])
    return _result("holdings", "now",
                   f"You hold {len(rows)} positions worth {_money(total_val)}; your biggest is {top['ticker']} at {_money(top['value'])}.",
                   rows=sorted(rows, key=lambda r: -r["value"])[:10], facts=[len(rows), total_val, top["value"]])


# ── recurring / subscriptions (reuse detect_recurring) ──
def subscriptions(db, start, end, label, question: str = "") -> dict:
    try:
        from app.routers.analytics import detect_recurring
        res = detect_recurring(db)
    except Exception:  # noqa: BLE001
        res = None
    items = res.get("recurring") if isinstance(res, dict) else (res or [])
    subs = [r for r in (items or []) if not r.get("is_income") and r.get("kind") in ("subscription", "bill")
            and not _LOAN_PAYMENT_CATEGORY.search(str(r.get("category") or ""))
            and not re.search(r"mortgage|home loan|lender|loan", str(r.get("merchant") or ""), re.I)]
    q0 = (question or "").lower()
    if re.search(r"\b(subscriptions?|memberships?|streaming)\b", q0):
        # "What subscriptions am I paying for" means services — not the weekly grocery run or fuel that the
        # cadence detector also sees as recurring.
        subs = [r for r in subs if not re.search(r"grocer|dining|restaurant|food|fuel|gas|transport|shopping|pharmacy",
                                                 str(r.get("category") or "") + " " + str(r.get("merchant") or ""), re.I)]
    if not subs:
        return _result("subscriptions", "now", "I don't see any recurring subscriptions or bills detected yet.", found=False)
    ranked = sorted(subs, key=lambda r: -(r.get("annual_cost") or 0))
    monthly = round(sum((r.get("annual_cost") or 0) for r in subs) / 12, 2)
    rows = [{"name": r.get("merchant"), "monthly": round((r.get("annual_cost") or 0) / 12, 2),
             "kind": r.get("kind"), "next_due": r.get("next_expected")} for r in ranked[:12]]
    q = (question or "").lower()
    if re.search(r"\bnext\b.*\b(charge|payment|bill|due|renew)\b|when('?s| is| does)\b.*\bnext\b", q):
        tgt = next((r for r in ranked if (r.get("merchant") or "").lower()
                    and ((r["merchant"].lower() in q) or any(t in q for t in re.split(r"\W+", r["merchant"].lower()) if len(t) > 3))), None)
        if tgt is None and len(ranked) == 1:
            tgt = ranked[0]
        if tgt is None:
            up = sorted([r for r in subs if r.get("next_expected")], key=lambda r: r.get("next_expected"))
            tgt = up[0] if up else None
        if tgt:
            amt = tgt.get("avg_amount") or tgt.get("latest_amount")
            return _result("subscriptions", "now",
                           f"Your next {tgt.get('merchant')} charge (~{_money(amt)}) is expected around {tgt.get('next_expected')}.",
                           rows=rows, facts=[amt] if amt else [])
    if re.search(r"\b(most expensive|biggest|priciest|largest|highest)\b", q):
        # A named period ("last month", "in August") means the largest charge that actually POSTED then —
        # not the detector's estimated monthly rate.
        if re.search(r"\b(this|last|previous)\s+(month|week|year)\b|\byesterday\b|\bsince\b", q) \
                or re.search(r"\b(january|february|march|april|june|july|august|september|october|november|december)\b", q):
            names = {(r.get("merchant") or "").lower() for r in subs}
            hits = [t for t in _spend_q(db).filter(Transaction.date >= start, Transaction.date <= end)
                    .order_by(Transaction.amount.desc()).limit(500).all()
                    if (t.display_name or "").lower() in names]
            if not hits:
                return _result("subscriptions", label, f"None of your recurring charges posted {_in(label)}.", rows=rows, found=False)
            t = hits[0]
            usual = next((r for r in subs if (r.get("merchant") or "").lower() == (t.display_name or "").lower()), {})
            usual_amt = usual.get("avg_amount")
            amt = round(float(t.amount), 2)
            ans = (f"Your largest recurring charge {_in(label)} was {_money(amt)} at {t.display_name} on "
                   f"{_fmt_day(t.date.isoformat())}" + (f" — it usually runs about {_money(usual_amt)}." if usual_amt else "."))
            top3 = "; ".join(f"{_money(round(float(x.amount), 2))} {x.display_name}" for x in hits[1:3])
            if top3:
                ans += f" Next: {top3}."
            return _result("subscriptions", label, ans,
                           rows=[{"merchant": x.display_name, "amount": round(float(x.amount), 2), "date": x.date.isoformat()} for x in hits[:8]],
                           facts=[round(float(x.amount), 2) for x in hits[:3]] + ([usual_amt] if usual_amt else []))
        top = ranked[0]
        return _result("subscriptions", "now",
                       f"Your most expensive recurring charge is {top.get('merchant')} at about {_money((top.get('annual_cost') or 0) / 12)}/month.",
                       rows=rows, facts=[round((top.get("annual_cost") or 0) / 12, 2)])
    if re.search(r"\b(anomal|went up|increase|changed|jump|higher)\b", q):
        anom = [r for r in subs if r.get("is_anomalous")]
        msg = (f"{len(anom)} recurring charge(s) look unusually high lately, e.g. {anom[0].get('merchant')}."
               if anom else "None of your recurring charges look unusually high right now.")
        return _result("subscriptions", "now", msg, rows=rows, facts=[len(anom)] if anom else [])
    if re.search(r"\b(overdue|late|missed)\b", q):
        od = [r for r in subs if r.get("is_overdue")]
        return _result("subscriptions", "now",
                       (f"{len(od)} recurring charge(s) look overdue." if od else "Nothing recurring looks overdue."),
                       rows=rows, facts=[len(od)] if od else [])
    if re.search(r"\bhow many\b", q):
        return _result("subscriptions", "now",
                       f"You have about {len(subs)} recurring subscriptions and bills, totaling roughly {_money(monthly)}/month.",
                       rows=rows, facts=[len(subs), monthly])
    return _result("subscriptions", "now",
                   f"You have about {len(subs)} recurring charges costing roughly {_money(monthly)}/month. "
                   f"Biggest: {ranked[0].get('merchant')} (~{_money((ranked[0].get('annual_cost') or 0) / 12)}/mo).",
                   rows=rows, facts=[len(subs), monthly, round((ranked[0].get("annual_cost") or 0) / 12, 2)])


# ── savings rate / income sources / stale accounts (reuse builders) ──
def savings_rate(db, start, end, label, question: str = "") -> dict:
    b = _reuse_bundle(db, "savings_rate")
    if not b or b.get("no_data"):
        return _result("savings_rate", "now", "I can't compute a savings rate yet — I don't see enough bank-visible income.", found=False)
    rate = b.get("visible_savings_rate_percent")
    save = b.get("monthly_savings_dollars")
    ans = f"Your bank-visible savings rate is about {rate}%"
    facts = []
    if rate is not None:
        facts.append(rate)
    if save is not None:
        ans += f", roughly {_money(save)} saved per month"
        facts.append(abs(save))
    ans += ". Pre-tax 401(k) deferrals would push the true rate higher."
    return _result("savings_rate", "trailing 90 days", ans,
                   rows=[{k: b.get(k) for k in ("visible_savings_rate_percent", "monthly_inflow_dollars", "monthly_outflow_dollars", "monthly_savings_dollars")}],
                   facts=facts)


def income_sources(db, start, end, label, question: str = "") -> dict:
    b = _reuse_bundle(db, "income_total")
    srcs = (b or {}).get("top_sources") or []
    if not b or b.get("no_data") or not srcs:
        return _result("income_sources", label, "I don't see distinct income sources in the window yet.", found=False)
    def _nm(s):
        return s.get("source") or s.get("merchant") or s.get("name") or "your main source"
    def _amt(s):
        return s.get("amount_dollars") or s.get("total_dollars") or s.get("amount")
    top = srcs[0]
    amt = _amt(top)
    ans = f"Your largest income source is {_nm(top)}" + (f" at {_money(amt)}" if amt else "") + f" {b.get('horizon_label', '')}.".rstrip()
    rows = [{"source": _nm(s), "amount": _amt(s)} for s in srcs[:8]]
    return _result("income_sources", b.get("horizon_label", label), ans, rows=rows, facts=[amt] if amt else [])


def stale_accounts(db, start, end, label, question: str = "") -> dict:
    b = _reuse_bundle(db, "stale_accounts")
    if not b or b.get("no_data"):
        tot = (b or {}).get("total_accounts")
        return _result("stale_accounts", "now",
                       f"All{f' {tot}' if tot else ''} of your accounts look up to date.", rows=[], facts=[])
    cnt = b.get("stale_count")
    tot = b.get("total_accounts")
    worst = (b.get("stale_accounts") or [{}])[0]
    ans = f"{cnt} of {tot} accounts are overdue for a refresh."
    if worst.get("account"):
        ans += f" Oldest: {worst['account']}."
    return _result("stale_accounts", "now", ans, rows=b.get("stale_accounts") or [], facts=[])


# ── per-category budget, goals, cash-flow runway (direct queries) ──
def budget_category(db, start, end, label, question: str = "") -> dict:
    from datetime import date as _date
    from app.models.budget import Budget
    today = _now()
    budget = db.query(Budget).filter_by(month=today.month, year=today.year).first()
    if not budget or not budget.categories:
        return _result("budget_category", "this month", "No category budgets are set for this month.", found=False)
    cat = _match_category(question, {bc.category for bc in budget.categories})
    if not cat:
        return _result("budget_category", "this month",
                       "Which budget category? Name it (e.g. 'dining') and I'll check it.", found=False)
    bc = next((x for x in budget.categories if x.category.lower() == cat.lower()), None)
    if not bc:
        return _result("budget_category", "this month", f"You don't have a budget set for {cat}.", found=False)
    spent = round(sum(float(t.amount) for t in
                      _spend_q(db).filter(Transaction.date >= today.replace(day=1), Transaction.date <= today).all()
                      if (t.display_category or "").lower() == cat.lower()), 2)
    limit = round(float(bc.limit_amount), 2)
    remaining = round(limit - spent, 2)
    ans = (f"You've spent {_money(spent)} of your {_money(limit)} {cat} budget this month — "
           f"{_money(abs(remaining))} {'left' if remaining >= 0 else 'over'}.")
    return _result("budget_category", "this month", ans,
                   rows=[{"category": cat, "spent": spent, "limit": limit, "remaining": remaining}],
                   facts=[spent, limit, abs(remaining)])


def goals(db, start, end, label, question: str = "") -> dict:
    from datetime import date as _date
    from app.models.savings_goal import SavingsGoal
    from app.models.account import Account
    gs = db.query(SavingsGoal).filter(SavingsGoal.is_active == 1).all()
    if not gs:
        return _result("goals", "now", "You don't have any active savings goals set up.", found=False)

    def cur(g):
        if g.manual_current_amount is not None:
            return float(g.manual_current_amount)
        ids = g.source_account_ids or []
        if not ids:
            return 0.0
        return sum(float(a.current_balance or 0) for a in db.query(Account).filter(Account.id.in_(ids)).all())

    q = (question or "").lower()
    target = next((g for g in gs if g.name and g.name.lower() in q), None)
    if target is None and len(gs) == 1:
        target = gs[0]
    if target is None:
        rows = [{"goal": g.name, "current": round(cur(g), 2), "target": round(float(g.target_amount), 2)} for g in gs]
        return _result("goals", "now",
                       f"You have {len(gs)} active goals: {', '.join(g.name for g in gs[:4])}. Ask about one by name for its progress.",
                       rows=rows, facts=[len(gs)])
    c = round(cur(target), 2)
    tgt = round(float(target.target_amount), 2)
    rem = round(tgt - c, 2)
    pct = round(c / tgt * 100, 1) if tgt else 0
    ans = (f"Your {target.name} goal is {pct}% funded — {_money(c)} of {_money(tgt)}, "
           f"{_money(abs(rem))} {'to go' if rem > 0 else 'over target'}.")
    facts = [c, tgt, abs(rem), pct]
    if target.target_date and rem > 0:
        months = max(1.0, (target.target_date - _now()).days / 30.0)
        need = round(rem / months, 2)
        ans += f" To reach it by {target.target_date.isoformat()}, save about {_money(need)}/month."
        facts.append(need)
    return _result("goals", "now", ans,
                   rows=[{"goal": target.name, "current": c, "target": tgt, "remaining": rem, "percent": pct}],
                   facts=facts)


def cash_flow_forecast(db, start, end, label, question: str = "") -> dict:
    """Forward-looking runway / projected balance / lowest point from current liquid cash + recent
    net burn. The low-point uses the analytics daily simulation (which knows upcoming bills)."""
    from datetime import date as _date, timedelta as _td
    from app.models.account import Account
    q0 = (question or "").lower()
    if re.search(r"\b(low(est)? (point|balance|cash)|trough|dip|when.*(lowest|negative)|go(ing)? negative)\b", q0):
        try:
            from app.routers.analytics import cash_flow_forecast as _cff
            res = _cff(days=90, db=db)
        except Exception:  # noqa: BLE001
            res = None
        lp = (res or {}).get("low_point")
        if lp and lp.get("date"):
            bal = round(float(lp.get("balance") or 0), 2)
            ans = (f"Over the next 90 days your projected low point is about {_money(bal)} around {lp['date']}"
                   + (" — that dips below zero, so plan ahead." if bal < 0 else "."))
            return _result("cash_flow_forecast", "next 90 days", ans, rows=[lp], facts=[abs(bal)])
        # no clean low point → fall through to the runway/projected answer below
    cash = round(sum(float(a.current_balance or 0) for a in db.query(Account).all()
                     if (a.subtype or "").lower() in ("checking", "savings", "money market", "cash management")
                     or (a.type or "").lower() == "depository"), 2)
    today = _now()
    since = today - _td(days=90)
    out = sum(float(a) for (a,) in _spend_q(db).filter(Transaction.date >= since).with_entities(Transaction.amount).all())
    inc = sum(-float(a) for (a,) in db.query(Transaction)
              .filter(Transaction.amount < 0, Transaction.is_transfer.is_(False), Transaction.is_refund.is_(False), Transaction.date >= since)
              .with_entities(Transaction.amount).all())
    monthly_net = round((inc - out) / 3.0, 2)
    if cash <= 0 and not out and not inc:
        return _result("cash_flow_forecast", "now", "I don't have enough cash-account history to project a runway yet.", found=False)
    q = (question or "").lower()
    days = 30
    m = re.search(r"(\d{2,3})\s*days", q)
    if m:
        days = min(180, max(7, int(m.group(1))))
    if monthly_net < 0:
        runway = round(cash / abs(monthly_net), 1)
        ans = (f"You have about {_money(cash)} in cash. At your recent net burn of about "
               f"{_money(abs(monthly_net))}/month, that's roughly {runway} months of runway.")
        return _result("cash_flow_forecast", "now", ans,
                       rows=[{"cash": cash, "monthly_net": monthly_net, "runway_months": runway}],
                       facts=[cash, abs(monthly_net), runway])
    proj = round(cash + monthly_net * (days / 30.0), 2)
    ans = (f"You have about {_money(cash)} in cash and you're roughly cash-flow positive "
           f"(~{_money(abs(monthly_net))}/month), so your projected balance in {days} days is about {_money(proj)}.")
    return _result("cash_flow_forecast", f"{days} days", ans,
                   rows=[{"cash": cash, "monthly_net": monthly_net, "projected": proj, "days": days}],
                   facts=[cash, abs(monthly_net), proj])


# ── Tier 2: loans, retirement, trading-tax, business, HSA (wrap existing services) ──
def loan_detail(db, start, end, label, question: str = "") -> dict:
    """Loan terms — balance, rate, monthly payment, projected payoff, or total owed. Reuses the
    debt_payoff amortization. Answers 'mortgage balance', 'when's it paid off', 'what's my rate',
    'monthly payment', 'how much do I owe on my car'."""
    try:
        from app.routers.analytics import debt_payoff
        res = debt_payoff(db)
    except Exception:  # noqa: BLE001
        res = None
    debts = res.get("debts") if isinstance(res, dict) else (res or [])
    debts = [d for d in (debts or []) if (d.get("balance") or 0) > 0]
    if not debts:
        return _result("loan_detail", "now", "I don't see any loans or balances owed.", found=False)
    q = (question or "").lower()
    # "When will I be debt free?" is about every loan, not the biggest one.
    if re.search(r"\bdebt[- ]?free\b|\bout of debt\b|\b(all|every)\b[^.?]*\b(loans?|debts?)\b[^.?]*\b(paid|gone|done)\b"
                 r"|\bpa(y|id) off\b[^.?]*\b(all|every(thing)?)\b", q):
        free = res.get("debt_free_date") if isinstance(res, dict) else None
        loans = [d for d in debts if d.get("on_loans_page")]
        if free and loans:
            last = max((d for d in loans if d.get("payoff_date")), key=lambda d: d["payoff_date"], default=None)
            which = f"your {len(loans)} loans would all" if len(loans) > 1 else f"your {loans[0].get('name') or 'loan'} would"
            ans = f"At what you're paying now, {which} be paid off around {_fmt_month_year(free)}"
            if last and len(loans) > 1:
                ans += f"; the last to go is {last.get('name')}"
            ans += "."
            left_out = res.get("loans_without_terms") or []
            if left_out:
                ans += f" That leaves out {', '.join(left_out)}, which has no rate or payment on file."
            if any("credit" in (d.get("kind") or "") for d in debts if not d.get("on_loans_page")):
                ans += " Credit card balances aren't in that date."
            return _result("loan_detail", "now", ans, rows=debts, facts=[len(loans)])
        return _result("loan_detail", "now",
                       "I can't work out a debt-free date yet: no loan has both a rate and a payment on file. "
                       "Add them on the Loans page.", found=False)
    named = None
    for d in debts:
        nm = (d.get("name") or "").lower()
        if nm and (nm in q or any(tok in q for tok in nm.split() if len(tok) > 3)):
            named = d
            break
    if re.search(r"\b(largest|biggest|highest|most)\b.*\b(debt|loan|owe|liabilit)\b|biggest (debt|loan)|owe (the )?most", q):
        t = max(debts, key=lambda d: d.get("balance") or 0)
        bal = round(float(t.get("balance") or 0), 2)
        return _result("loan_detail", "now", f"Your largest debt is {t.get('name')} at {_money(bal)}.",
                       rows=debts, facts=[bal])
    if re.search(r"\b(total debt|how much (do i owe|debt)|all my (loans|debt))\b", q):
        tot = round(sum(float(d.get("balance") or 0) for d in debts), 2)
        return _result("loan_detail", "now", f"You owe about {_money(tot)} across {len(debts)} loans/balances.",
                       rows=debts, facts=[tot, len(debts)])
    t = named or max(debts, key=lambda d: d.get("balance") or 0)
    nm = t.get("name") or "your loan"
    bal = round(float(t.get("balance") or 0), 2)
    rate, pay, payoff = t.get("annual_rate_pct"), t.get("monthly_payment"), t.get("payoff_date")
    if re.search(r"\b(total interest|how much interest|lifetime interest|interest (i'?ll|will i) pay)\b", q):
        ti = t.get("total_remaining_interest", t.get("total_interest", t.get("remaining_interest")))
        if ti is not None:
            return _result("loan_detail", "now",
                           f"You're projected to pay about {_money(ti)} in remaining interest on your {nm}.",
                           rows=[t], facts=[round(float(ti), 2)])
        return _result("loan_detail", "now",
                       f"I can't project total interest on your {nm} without its rate and payment on file.", found=False)
    if re.search(r"\b(rate|apr|interest rate)\b", q) and rate is not None:
        return _result("loan_detail", "now", f"Your {nm} interest rate is {rate}%.", rows=[t], facts=[rate])
    if re.search(r"\b(payment|monthly|per month)\b", q) and pay:
        escrow = t.get("escrow_monthly")
        if escrow:
            total = round(pay + escrow, 2)
            return _result("loan_detail", "now",
                           f"Your {nm} monthly payment is {_money(total)}: {_money(pay)} toward the loan and {_money(escrow)} of escrow.",
                           rows=[t], facts=[total, pay, escrow])
        return _result("loan_detail", "now", f"Your {nm} monthly payment is {_money(pay)}.", rows=[t], facts=[pay])
    if re.search(r"\b(paid off|payoff|pay off|when|how long)\b", q) and payoff:
        return _result("loan_detail", "now", f"At the current payment, your {nm} is projected to be paid off around {_fmt_month_year(payoff)}.",
                       rows=[t], facts=[bal])
    ans = f"Your {nm} balance is {_money(bal)}"
    facts = [bal]
    if rate is not None:
        ans += f" at {rate}%"
        facts.append(rate)
    if payoff:
        ans += f", projected to be paid off around {_fmt_month_year(payoff)}"
    return _result("loan_detail", "now", ans + ".", rows=[t], facts=facts)


def retirement(db, start, end, label, question: str = "") -> dict:
    """Current retirement SAVINGS (grounded). The forward projection is assumption-laden and lives on
    the Retirement tab, so we report the real balance and defer the projection — never speak a made-up
    projected number as if it were a fact."""
    from app.models.account import Account
    kw = ("401k", "401(k)", "403b", "457", "ira", "roth", "retirement", "pension", "sep", "simple")
    accts = []
    for a in db.query(Account).all():
        blob = " ".join([a.subtype or "", a.name or "", a.custom_name or "", a.type or ""]).lower()
        if any(k in blob for k in kw) and float(a.current_balance or 0) > 0:
            accts.append(a)
    if not accts:
        return _result("retirement", "now", "I don't see any retirement accounts recorded.", found=False)
    total = round(sum(float(a.current_balance or 0) for a in accts), 2)
    rows = [{"account": a.custom_name or a.name, "balance": round(float(a.current_balance or 0), 2),
             "kind": a.subtype or a.type} for a in sorted(accts, key=lambda a: -(a.current_balance or 0))]
    ql = (question or "").lower()
    if re.search(r"\b(pre.?tax|roth|traditional|tax bucket|taxable)\b", ql):
        roth = round(sum(float(a.current_balance or 0) for a in accts
                         if "roth" in (" ".join([a.subtype or "", a.name or "", a.custom_name or ""]).lower())), 2)
        pretax = round(total - roth, 2)
        return _result("retirement", "now",
                       f"Of your {_money(total)} in retirement, about {_money(pretax)} is pre-tax and {_money(roth)} is Roth (tax-free).",
                       rows=rows, facts=[pretax, roth, total])
    ans = f"You have about {_money(total)} across {len(accts)} retirement account{'s' if len(accts) != 1 else ''}."
    if re.search(r"\b(on track|retire|projection|enough|when can i)\b", ql):
        ans += " A full on-track projection depends on the assumptions you set — open the Retirement tab for that."
    return _result("retirement", "now", ans, rows=rows, facts=[total, len(accts)])


def trading_tax(db, start, end, label, question: str = "") -> dict:
    """Realized capital gains this year — net, short vs long term, and wash-sale disallowed. Reads the
    Trading Tax page's own summary, so the figures match it (taxable accounts only). Answers
    'realized gains this year', 'short vs long term', 'any wash sales'."""
    try:
        from app.routers.investments import trading_tax as trading_tax_page
        from app.services.mobile_docs import call_endpoint
        res = call_endpoint(trading_tax_page, db=db, year=_now().year)["summary"]
    except Exception:  # noqa: BLE001
        return _result("trading_tax", "this year", "I can't work out realized gains right now — the Trading Tax page has the detail.", found=False)
    net, st, lt, wash = res["net_realized"], res["st_net"], res["lt_net"], res["wash_sale_disallowed"]
    if not res["match_count"]:
        return _result("trading_tax", "this year", "I don't see any realized gains or losses this year.", found=False)
    def gain_or_loss(x: float) -> str:
        return f"a {_money(abs(x))} {'loss' if x < 0 else 'gain'}" if round(x) else _money(0)

    q = (question or "").lower()
    if re.search(r"\bwash\b", q):
        w = round(float(wash or 0), 2)
        return _result("trading_tax", "this year",
                       (f"You have about {_money(w)} in wash-sale disallowed losses this year." if w else "No wash-sale issues are flagged this year."),
                       facts=[w] if w else [])
    if re.search(r"\bcarr(y|ies|ied) (over|forward)\b|\bcarry(over|forward)\b|\bloss carr", q):
        n = float(net or 0)
        if n >= 0:
            return _result("trading_tax", "this year",
                           "You don't have a capital-loss carryover — your realized total this year isn't a net loss.", facts=[])
        deductible = max(n, -3000.0)            # IRS caps the annual deduction at $3,000
        carry = round(n - deductible, 2)        # the portion beyond $3k carries to next year
        if carry == 0:
            return _result("trading_tax", "this year",
                           f"Your realized loss is about {_money(abs(n))}, all deductible this year — nothing carries forward.",
                           facts=[abs(n)])
        return _result("trading_tax", "this year",
                       f"Your realized loss is about {_money(abs(n))}; about {_money(3000)} is deductible this year and "
                       f"roughly {_money(abs(carry))} carries forward to next year.",
                       facts=[abs(n), 3000, abs(carry)])
    if re.search(r"\b(short|long)[- ]?term\b", q) and (st is not None or lt is not None):
        return _result("trading_tax", "this year",
                       f"Realized so far this year: {gain_or_loss(st)} short-term and {gain_or_loss(lt)} long-term.",
                       facts=[abs(st or 0), abs(lt or 0)])
    n = round(float(net or 0), 2)
    ans = f"Your net realized result this year is {gain_or_loss(n)}"
    facts = [abs(n)]
    if st is not None and lt is not None:
        ans += f" ({gain_or_loss(st)} short-term, {gain_or_loss(lt)} long-term)"
        facts += [abs(st), abs(lt)]
    return _result("trading_tax", "this year", ans + ".", facts=facts)


def business_summary(db, start, end, label, question: str = "") -> dict:
    """Business income / expenses / net over the trailing year (Schedule-C-ish). Reuses
    businesses_overview. Answers 'business income', 'business expenses', 'business net'."""
    try:
        from app.routers.business import businesses_overview
        res = businesses_overview(months=12, db=db)
    except Exception:  # noqa: BLE001
        res = None
    totals = (res or {}).get("totals") or {}
    biz = (res or {}).get("businesses") or []
    inc, exp, net = totals.get("income"), totals.get("expenses"), totals.get("net")
    if not biz and inc is None:
        return _result("business", "the past 12 months", "I don't see any business-tagged activity yet.", found=False)
    q = (question or "").lower()
    if re.search(r"\b(margin|profit margin)\b", q) and inc:
        m = round((net or 0) / inc * 100, 1) if inc else 0
        return _result("business", "the past 12 months",
                       f"Your business profit margin is about {m}% (net {_money(net or 0)} on {_money(inc)} revenue).",
                       rows=biz, facts=[m])
    if re.search(r"\bexpenses?\b", q) and exp is not None:
        return _result("business", "the past 12 months",
                       f"Your business expenses over the past 12 months are about {_money(exp)}.", rows=biz, facts=[abs(exp)])
    if re.search(r"\b(income|revenue|gross)\b", q) and inc is not None:
        return _result("business", "the past 12 months",
                       f"Your business income over the past 12 months is about {_money(inc)}.", rows=biz, facts=[abs(inc)])
    ans = (f"Over the past 12 months your business shows about {_money(inc or 0)} income and "
           f"{_money(exp or 0)} expenses — net {_money(net or 0)}.")
    return _result("business", "the past 12 months", ans, rows=biz,
                   facts=[abs(inc or 0), abs(exp or 0), abs(net or 0)])


def hsa(db, start, end, label, question: str = "") -> dict:
    """HSA contributions vs the IRS limit (room left) or balance. Reuses hsa_status."""
    from datetime import date as _date
    try:
        from app.routers.analytics import hsa_status
        res = hsa_status(year=_now().year, db=db)
    except Exception:  # noqa: BLE001
        res = None
    if not isinstance(res, dict):
        return _result("hsa", "this year", "I don't see HSA data yet.", found=False)
    accts = res.get("accounts") or []
    limits = res.get("limits") or {}
    contributed = res.get("contributed", res.get("contributions_ytd", res.get("ytd_contributions")))
    fam = limits.get("family")
    bal = round(sum(float(a.get("current_balance") or 0) for a in accts), 2) if accts else 0.0
    if not accts and contributed is None:
        return _result("hsa", "this year", "I don't see an HSA on file.", found=False)
    q = (question or "").lower()
    if contributed is not None and fam and re.search(r"\b(room|left|remaining|how much more|can i (still )?contribute|limit)\b", q):
        rem = round(float(fam) - float(contributed), 2)
        return _result("hsa", "this year",
                       f"You've contributed about {_money(contributed)} to your HSA this year; the family limit is "
                       f"{_money(fam)}, so about {_money(rem)} of room is left.", facts=[contributed, fam, abs(rem)])
    if contributed is not None:
        ans = f"You've contributed about {_money(contributed)} to your HSA this year"
        facts = [contributed]
        if fam:
            ans += f" (family limit {_money(fam)})"
            facts.append(fam)
        return _result("hsa", "this year", ans + ".", facts=facts)
    return _result("hsa", "now", f"Your HSA balance is about {_money(bal)}.", facts=[bal])


# ── Tier 3 (read-only insight surfaces): agent status + market signals ──
def _safe_call(fn, *a, **k):
    try:
        return fn(*a, **k)
    except Exception:  # noqa: BLE001
        return None


def agent_status(db, start, end, label, question: str = "") -> dict:
    """READ-ONLY status of the trading agent — what it holds, what's pending YOUR approval, cash/
    deployable, and whether it's armed. Insight only: this never places, approves, or changes
    anything (placement stays your in-app Approve)."""
    from app.database import is_demo_session
    if is_demo_session(db):     # the agent's files are the owner's real ones
        return _result("agent_status", "now", "The trading agent isn't part of the demo.")
    from app.routers import agent_trading as at
    status = _safe_call(at.agent_trading_status) or {}
    q = (question or "").lower()

    def _pending():
        props = _safe_call(at.agent_trading_proposals, status="pending")
        return (props.get("proposals") if isinstance(props, dict) else props) or []

    def _positions():
        pos = _safe_call(at.agent_trading_positions) or {}
        return (pos.get("positions") if isinstance(pos, dict) else pos) or []

    if re.search(r"\b(pending|approv|to approve|waiting|queue|review|proposal)\b", q):
        pend = _pending()
        if not pend:
            return _result("agent_status", "now", "Nothing is waiting for your approval right now.", facts=[])
        tickers = ", ".join(p.get("ticker") for p in pend[:5] if p.get("ticker"))
        return _result("agent_status", "now",
                       f"You have {len(pend)} agent proposal(s) waiting for your approval" + (f": {tickers}." if tickers else "."),
                       rows=pend[:10], facts=[len(pend)])
    if re.search(r"\b(positions?|holding|own|sleeve)\b", q):
        pos = _positions()
        if not pos:
            return _result("agent_status", "now", "The agent isn't holding any positions right now.", facts=[])
        names = ", ".join((p.get("ticker") or p.get("symbol")) for p in pos[:5] if (p.get("ticker") or p.get("symbol")))
        return _result("agent_status", "now",
                       f"The agent holds {len(pos)} position(s)" + (f": {names}." if names else "."),
                       rows=pos[:10], facts=[len(pos)])
    if re.search(r"\b(cash|deployable|deploy|buying power|to trade)\b", q):
        if not status.get("connected"):
            return _result("agent_status", "now", "The trading agent isn't connected right now.")
        cash, dep = status.get("cash"), status.get("deployable")
        ans = (f"The agent has {_money(cash)} in cash, about {_money(dep)} deployable right now."
               if dep is not None else f"The agent has {_money(cash)} in cash.")
        return _result("agent_status", "now", ans, facts=[v for v in [cash, dep] if v is not None])
    if re.search(r"\b(mode|armed|on|running|active|paused|live|enabled|status)\b", q):
        return _result("agent_status", "now",
                       "The trading agent is armed (live)." if status.get("armed")
                       else "The trading agent is read-only / not armed right now.", facts=[])
    # default summary
    if not status.get("connected"):
        return _result("agent_status", "now", "The trading agent isn't connected right now.")
    pos, pend = _positions(), _pending()
    return _result("agent_status", "now",
                   f"The agent is {'armed' if status.get('armed') else 'read-only'}, holds {len(pos)} position(s), "
                   f"with {len(pend)} proposal(s) pending your approval.",
                   rows=pos[:10], facts=[len(pos), len(pend)])


def market_signals(db, start, end, label, question: str = "") -> dict:
    """READ-ONLY read on the active research domain — sector rotation temperature and
    congressional/insider activity. Insight only; conviction stays hand-curated."""
    try:
        from app.services import research_store as rs
        dom = rs.get_active_domain() or (rs.list_domains() or [None])[0]
    except Exception:  # noqa: BLE001
        dom = None
    if not dom:
        return _result("market_signals", "now", "I don't have a research domain set up yet.", found=False)
    q = (question or "").lower()
    if re.search(r"\b(rotation|temperature|sector (heat|rotation)|how hot)\b", q):
        agg = _safe_call(lambda: __import__("app.routers.rotation", fromlist=["rotation_overview"]).rotation_overview(dom))
        if isinstance(agg, dict):
            ov = agg.get("overview") if isinstance(agg.get("overview"), dict) else agg
            temp = ov.get("temperature", ov.get("score"))
            stage = ov.get("stage", ov.get("label"))
            if temp is not None:
                return _result("market_signals", "now",
                               f"The {dom} rotation reads about {temp}/100" + (f" — {stage}." if stage else "."),
                               facts=[temp] if isinstance(temp, (int, float)) else [])
        return _result("market_signals", "now", "I don't have a rotation reading for your research domain yet.", found=False)
    if re.search(r"\b(congress|insider|political|government contract|buying|lobby)\b", q):
        pf = _safe_call(lambda: __import__("app.services.research_join", fromlist=["get_political_flow"]).get_political_flow(dom))
        rows = (pf or {}).get("rows") or []
        if not rows:
            return _result("market_signals", "now",
                           "I don't see notable congressional or insider activity in your research set right now.")
        lead = rows[0]
        buyers = lead.get("buyers_90d")
        ans = (f"In your {dom} research set, the standout is {lead.get('ticker')}"
               + (f" with {buyers} congressional buyer(s) in the last 90 days." if buyers else "."))
        return _result("market_signals", "now", ans, rows=rows[:10], facts=[buyers] if buyers else [])
    return _result("market_signals", "now",
                   f"Your active research domain is {dom}. Ask about the rotation temperature, or congressional/insider activity.")


# ── transaction search (filter by merchant / category / min amount + window) ──
def transaction_search(db, start, end, label, question: str = "") -> dict:
    """List/aggregate transactions matching filters — 'what did I buy at Amazon yesterday',
    'every purchase over $500 this month', 'transactions on dining over $100'."""
    q = (question or "").lower()
    m = _match_merchant(q, _known_merchants(db))
    cat = _match_category(q, _known_categories(db))
    minamt = None
    mm = re.search(r"(?:over|above|more than|greater than|>)\s*\$?\s*([\d,]+(?:\.\d+)?)", q)
    if mm:
        try:
            minamt = float(mm.group(1).replace(",", ""))
        except ValueError:
            minamt = None
    if not (m or cat or minamt is not None):
        # "what did I buy yesterday / this week" — a time window IS the filter.
        if re.search(r"\b(yesterday|today|this week|last week|this month|last month|weekend|\d+ days)\b", q):
            txns = (_spend_q(db).filter(Transaction.date >= start, Transaction.date <= end)
                    .order_by(Transaction.date.desc(), Transaction.amount.desc()).all())
            if not txns:
                return _result("transaction_search", label, f"No purchases {_in(label)}.", found=False)
            total = round(sum(float(t.amount) for t in txns), 2)
            rows = [{"date": t.date.isoformat(), "merchant": t.display_name, "amount": round(float(t.amount), 2),
                     "category": t.display_category} for t in txns[:12]]
            lead = ", ".join(f"{_money(r['amount'])} at {r['merchant']}" for r in rows[:4])
            more = f" and {len(txns) - 4} more" if len(txns) > 4 else ""
            ans = f"{len(txns)} purchase{'s' if len(txns) != 1 else ''} {_in(label)} totaling {_money(total)}: {lead}{more}."
            return _result("transaction_search", label, ans, rows=rows, facts=[len(txns), total] + [r["amount"] for r in rows])
        return _result("transaction_search", label,
                       "Tell me a merchant, category, or amount to filter by (e.g. 'purchases over $200 at Costco').",
                       found=False)
    txns = _spend_q(db).filter(Transaction.date >= start, Transaction.date <= end).all()
    filt = txns
    if m:
        filt = [t for t in filt if t.display_name == m]
    if cat:
        filt = [t for t in filt if (t.display_category or "").lower() == cat.lower()]
    if minamt is not None:
        filt = [t for t in filt if float(t.amount) >= minamt]
    crit = []
    if m:
        crit.append(f"at {m}")
    if cat:
        crit.append(f"in {cat}")
    if minamt is not None:
        crit.append(f"over {_money(minamt)}")
    crit_s = (" " + " ".join(crit)) if crit else ""
    if not filt:
        return _result("transaction_search", label, f"I don't see any purchases{crit_s} {_in(label)}.", found=False)
    filt.sort(key=lambda t: -float(t.amount))
    total = round(sum(float(t.amount) for t in filt), 2)
    n = len(filt)
    rows = [{"date": t.date.isoformat(), "merchant": t.display_name, "amount": round(float(t.amount), 2),
             "category": t.display_category} for t in filt[:12]]
    ans = (f"I found {n} purchase(s){crit_s} {_in(label)} totaling {_money(total)}; "
           f"the largest was {_money(filt[0].amount)} at {filt[0].display_name}.")
    return _result("transaction_search", label, ans, rows=rows, facts=[n, total, round(float(filt[0].amount), 2)])


def spending_compare(db, start, end, label, question: str = "") -> dict:
    """This-period vs prior-period spending — 'did I spend more this month than last', 'how does my
    spending compare to last month'. Calendar phrasing compares month-to-date with the same days of
    last month (a fair pace comparison) and also gives last month's full total."""
    q = (question or "").lower()
    # Calendar comparison is the default — people mean "this month vs last month" unless they say
    # "30 days" / "this week" / "this year" explicitly.
    if not re.search(r"\b(\d+ days|week|year|quarter)\b", q):
        today = _now()
        mtd_start = today.replace(day=1)
        prev_end_full = mtd_start - timedelta(days=1)
        prev_start = prev_end_full.replace(day=1)
        prev_same = min(today.day, prev_end_full.day)
        prev_end_same = prev_start.replace(day=prev_same)
        def _net(a, b):
            out = sum(float(x) for (x,) in _spend_q(db).filter(Transaction.date >= a, Transaction.date <= b)
                      .with_entities(Transaction.amount).all())
            return round(out + sum(float(t.amount) for t in _refund_rows(db, a, b)), 2)
        cur = _net(mtd_start, today)
        prev_same_total = _net(prev_start, prev_end_same)
        prev_full = _net(prev_start, prev_end_full)
        if prev_full == 0 and cur == 0:
            return _result("spending_compare", "this month", "I don't see spending in either month to compare.", found=False)
        chg = round(cur - prev_same_total, 2)
        direction = "more" if chg > 0 else "less" if chg < 0 else "the same"
        ans = (f"So far this month you've spent {_money(cur)}, {_money(abs(chg))} {direction} than by day {today.day} of "
               f"last month ({_money(prev_same_total)}). Last month finished at {_money(prev_full)}.")
        facts = [cur, abs(chg), prev_same_total, prev_full, today.day]
        if re.search(r"\b(why|what('?s| is) driving|driver|drove|because|where|which categor)\b", q):
            # Name the categories that moved most vs the same days last month.
            def _by_cat(a, b):
                agg = {}
                for t in _spend_q(db).filter(Transaction.date >= a, Transaction.date <= b).all() + _refund_rows(db, a, b):
                    agg[t.display_category] = agg.get(t.display_category, 0.0) + float(t.amount)
                return agg
            cur_c, prev_c = _by_cat(mtd_start, today), _by_cat(prev_start, prev_end_same)
            deltas = sorted(((c, round(cur_c.get(c, 0.0) - prev_c.get(c, 0.0), 2)) for c in set(cur_c) | set(prev_c)),
                            key=lambda kv: -abs(kv[1]))
            ups = [(c, d) for c, d in deltas if d > 0][:3]
            if ups:
                ans += " The biggest increases: " + ", ".join(f"{c} +{_money(d)}" for c, d in ups) + "."
                facts += [d for _, d in ups]
        return _result("spending_compare", "this month", ans,
                       rows=[{"mtd": cur, "last_month_same_day": prev_same_total, "last_month_total": prev_full, "change": chg}],
                       facts=facts)
    b = _reuse_bundle(db, "spending_total")
    comp = (b or {}).get("comparison")
    if not b or b.get("no_data") or not comp:
        return _result("spending_compare", label, "I don't have a clean prior period to compare against yet.", found=False)
    if comp.get("prior_period_unreliable"):
        return _result("spending_compare", b.get("horizon_label", label),
                       "There isn't enough synced history before this period to compare against.", found=False)
    cur = b.get("total_spent_dollars")
    chg = comp.get("change_dollars")
    lbl = b.get("horizon_label", label)
    if cur is None or chg is None:
        return _result("spending_compare", lbl, "I can't compare spending periods right now.", found=False)
    direction = "up" if chg >= 0 else "down"
    ans = (f"You've spent {_money(cur)} {lbl}, {direction} {_money(abs(chg))} vs the prior period "
           f"({_money(comp.get('prior_total_dollars'))}).")
    return _result("spending_compare", lbl, ans,
                   rows=[{k: comp.get(k) for k in ("prior_total_dollars", "change_dollars", "change_percent")}],
                   facts=[v for v in [cur, abs(chg), comp.get("prior_total_dollars")] if v is not None])


# ── composition: compare two entities (the L3 comparison ceiling) ──
def compare(db, start, end, label, question: str = "") -> dict:
    """Compose two retrievals into a grounded comparison — two tickers ('AAPL gain vs VTI gain'),
    two categories ('more on dining or groceries'), or two merchants ('Costco vs Amazon'). Still
    deterministic: each side is a real query; we only juxtapose the two facts."""
    q = (question or "").lower()

    # two tickers (by symbol or distinctive name token)
    held = _held(db)
    picks = []
    for r in held:
        t = (r["ticker"] or "").lower()
        nm = (r["name"] or "").lower()
        if (t and re.search(r"\b" + re.escape(t) + r"\b", q)) or (nm and nm in q) \
                or (nm and any(tok in q for tok in nm.split() if len(tok) > 3)):
            if r["ticker"] not in {p["ticker"] for p in picks}:
                picks.append(r)
    if len(picks) >= 2:
        a, b = picks[0], picks[1]

        def g(x):
            d = x["gain"] or 0
            return (f"{x['ticker']} is {'up' if d >= 0 else 'down'} {_money(abs(d))}"
                    + (f" ({x['gain_pct']}%)" if x["gain_pct"] is not None else ""))
        return _result("compare", "now", f"{g(a)}, while {g(b)}.", rows=[a, b],
                       facts=[abs(a["gain"] or 0), abs(b["gain"] or 0)])

    txns = _spend_q(db).filter(Transaction.date >= start, Transaction.date <= end).all()

    # two categories
    cats = []
    for c in _known_categories(db):
        cl = c.lower()
        if (cl in q or any(t in q for t in re.split(r"[^a-z]+", cl) if len(t) > 3)) and c not in cats:
            cats.append(c)
    if len(cats) >= 2:
        a, b = cats[0], cats[1]
        av = round(sum(float(t.amount) for t in txns if (t.display_category or "").lower() == a.lower()), 2)
        bv = round(sum(float(t.amount) for t in txns if (t.display_category or "").lower() == b.lower()), 2)
        more = a if av >= bv else b
        return _result("compare", label, f"In {label} you spent {_money(av)} on {a} and {_money(bv)} on {b} — more on {more}.",
                       rows=[{"category": a, "total": av}, {"category": b, "total": bv}], facts=[av, bv])

    # two merchants
    merch = []
    for n in _known_merchants(db):
        nl = (n or "").lower()
        if nl and (nl in q or any(t in q for t in re.split(r"\W+", nl) if len(t) > 3)) and n not in merch:
            merch.append(n)
    if len(merch) >= 2:
        a, b = merch[0], merch[1]
        av = round(sum(float(t.amount) for t in txns if t.display_name == a), 2)
        bv = round(sum(float(t.amount) for t in txns if t.display_name == b), 2)
        more = a if av >= bv else b
        return _result("compare", label, f"In {label} you spent {_money(av)} at {a} and {_money(bv)} at {b} — more at {more}.",
                       rows=[{"merchant": a, "total": av}, {"merchant": b, "total": bv}], facts=[av, bv])

    return _result("compare", label, "Tell me two specific things to compare — two tickers, two categories, or two merchants.",
                   found=False)


def average_spend(db, start, end, label, question: str = "") -> dict:
    """Average purchase size, optionally scoped to a merchant or category — 'average size of my
    Amazon orders', 'what's my typical grocery run'."""
    q = (question or "").lower()
    cat = _match_category(q, _known_categories(db))
    m = None if cat else _match_merchant(q, _known_merchants(db))
    txns = _spend_q(db).filter(Transaction.date >= start, Transaction.date <= end).all()
    scope = ""
    if m:
        txns = [t for t in txns if t.display_name == m]
        scope = f" at {m}"
    elif cat:
        txns = [t for t in txns if (t.display_category or "").lower() == cat.lower()]
        scope = f" on {cat}"
    if not txns:
        return _result("average_spend", label, f"I don't see any purchases{scope} {_in(label)}.", found=False)
    avg = round(sum(float(t.amount) for t in txns) / len(txns), 2)
    return _result("average_spend", label,
                   f"Your average purchase{scope} {_in(label)} is about {_money(avg)} across {len(txns)} transaction{'s' if len(txns) != 1 else ''}.",
                   facts=[avg, len(txns)])


def duplicate_charges(db, start, end, label, question: str = "") -> dict:
    """Possible duplicate charges — same merchant + same amount more than once in the window."""
    txns = _spend_q(db).filter(Transaction.date >= start, Transaction.date <= end).order_by(Transaction.date).all()
    groups: dict = {}
    for t in txns:
        groups.setdefault((t.display_name, round(float(t.amount), 2)), []).append(t)
    # A real duplicate is the SAME merchant + SAME amount within a few days. Twelve $6 coffees over a
    # month is a habit, not a billing error — so pair up charges no more than 3 days apart.
    dups = []
    for (nm, amt), v in groups.items():
        # <2 can't be a duplicate; ≥5 identical charges in a month is a habit (the daily coffee), and
        # tiny amounts aren't worth a flag.
        if len(v) < 2 or len(v) >= 5 or amt < 10:
            continue
        v.sort(key=lambda t: t.date)
        for a, b in zip(v, v[1:]):
            if 0 <= (b.date - a.date).days <= 3:
                dups.append({"merchant": nm, "amount": amt, "first": a.date.isoformat(), "second": b.date.isoformat()})
    dups.sort(key=lambda d: -d["amount"])
    if not dups:
        return _result("duplicate_charges", label,
                       f"I don't see any likely duplicate charges {_in(label)} — nothing billed twice at the same "
                       "place for the same amount within a few days.")
    d0 = dups[0]
    same_day = d0["first"] == d0["second"]
    when = f"on {_fmt_day(d0['first'])}" if same_day else f"on {_fmt_day(d0['first'])} and again {_fmt_day(d0['second'])}"
    ans = (f"{len(dups)} possible duplicate{'s' if len(dups) != 1 else ''} {_in(label)}: {_money(d0['amount'])} at "
           f"{d0['merchant']} {when}.")
    if len(dups) > 1:
        ans += f" Also {_money(dups[1]['amount'])} at {dups[1]['merchant']}."
    return _result("duplicate_charges", label, ans, rows=dups[:8], facts=[len(dups)] + [d["amount"] for d in dups[:2]])


def home_equity(db, start, end, label, question: str = "") -> dict:
    """Home equity = real-estate asset value − mortgage owed. A real grounded number, so we compute
    it rather than refusing."""
    from app.models.manual_asset import ManualAsset
    from app.models.account import Account
    homes = [m for m in db.query(ManualAsset).all()
             if (m.side or "asset") == "asset"
             and (m.type or "").lower().replace(" ", "_") in ("real_estate", "property", "home", "house")
             and float(m.current_value or 0) > 0]
    if not homes:
        return _result("home_equity", "now", "I don't see a home or real-estate asset on file to compute equity.", found=False)
    val = round(sum(float(m.current_value or 0) for m in homes), 2)
    loans = db.query(Account).all()
    mort = round(sum(float(a.current_balance or 0) for a in loans
                     if (a.type or "").lower() == "loan"
                     and re.search(r"mortgage|home", ((a.name or "") + " " + (a.subtype or "")).lower())), 2)
    if mort == 0:   # no clearly-mortgage loan tagged → fall back to all loan balances
        mort = round(sum(float(a.current_balance or 0) for a in loans if (a.type or "").lower() == "loan"), 2)
    eq = round(val - mort, 2)
    return _result("home_equity", "now",
                   f"Your home is valued at about {_money(val)} with roughly {_money(mort)} in mortgage debt — "
                   f"about {_money(eq)} in equity.",
                   rows=[{"home_value": val, "mortgage": mort, "equity": eq}], facts=[val, mort, abs(eq)])


def investment_transactions(db, start, end, label, question: str = "", *, limit: int = 12) -> dict:
    """Investment buys / sells / dividends from the InvestmentTransaction table — distinct from
    spending transactions. 'show my investment transactions', 'what did I buy/sell', 'my dividends'."""
    from app.models.investment_transaction import InvestmentTransaction
    from app.models.security import Security
    q = (question or "").lower()
    txns = db.query(InvestmentTransaction).order_by(InvestmentTransaction.date.desc()).limit(80).all()
    if re.search(r"\bdividend", q):
        txns = [t for t in txns if "dividend" in ((t.type or "") + (t.subtype or "")).lower()]
    elif re.search(r"\b(bought|buy|purchas)", q):
        txns = [t for t in txns if (t.type or "").lower() == "buy"]
    elif re.search(r"\b(sold|sell|sale)", q):
        txns = [t for t in txns if (t.type or "").lower() == "sell"]
    txns = txns[:limit]
    if not txns:
        return _result("investment_transactions", "recent", "I don't see any investment transactions recorded.", found=False)
    secmap = {s.plaid_security_id: (s.ticker_symbol or s.name) for s in db.query(Security).all()}
    rows = [{"date": t.date.isoformat(), "type": t.type, "ticker": secmap.get(t.plaid_security_id, "—"),
             "shares": round(float(t.quantity or 0), 4), "amount": round(float(t.amount or 0), 2)} for t in txns]
    lead = rows[0]
    ans = f"Your most recent investment activity: {lead['type'] or 'trade'} {lead['ticker']} for {_money(abs(lead['amount']))} on {lead['date']}."
    return _result("investment_transactions", "recent", ans, rows=rows, facts=[abs(lead["amount"])])


_DOW = {"monday": 0, "tuesday": 1, "wednesday": 2, "thursday": 3, "friday": 4, "saturday": 5, "sunday": 6}


def day_of_week(db, start, end, label, question: str = "") -> dict:
    """Average spend for a weekday — 'what's my typical Monday spending', 'which day do I spend most'."""
    from datetime import date as _date, timedelta as _td
    from collections import defaultdict
    q = (question or "").lower()
    target = next(((n, i) for n, i in _DOW.items() if n in q), None)
    since = _now() - _td(days=84)
    txns = _spend_q(db).filter(Transaction.date >= since).all()
    if not txns:
        return _result("day_of_week", "~12 weeks", "I don't see enough spending history to average by day yet.", found=False)
    agg = defaultdict(lambda: [0.0, set()])
    for t in txns:
        agg[t.date.weekday()][0] += float(t.amount)
        agg[t.date.weekday()][1].add(t.date)

    def avg(idx):
        tot, dates = agg[idx]
        return round(tot / (len(dates) or 1), 2)

    if target:
        a = avg(target[1])
        return _result("day_of_week", "~12 weeks",
                       f"You spend about {_money(a)} on a typical {target[0].title()} (last ~12 weeks).", facts=[a])
    ranked = sorted(((n, avg(i)) for n, i in _DOW.items()), key=lambda x: -x[1])
    top, low = ranked[0], ranked[-1]
    return _result("day_of_week", "~12 weeks",
                   f"Your priciest day is {top[0].title()} (~{_money(top[1])} on average); lowest is {low[0].title()} (~{_money(low[1])}).",
                   rows=[{"day": n, "avg": v} for n, v in ranked], facts=[top[1]])


def financial_pulse(db, start, end, label, question: str = "") -> dict:
    """The 0–100 financial-health score (and its debt-to-assets component) from the analytics
    financial-pulse model. 'what's my financial health score', 'what's my debt-to-assets ratio'."""
    try:
        from app.routers.analytics import financial_pulse as _fp
        res = _fp(monthly_payroll_deferral=0, db=db)
    except Exception:  # noqa: BLE001
        res = None
    if not isinstance(res, dict):
        return _result("financial_pulse", "now", "I can't compute your financial health score right now.", found=False)
    q = (question or "").lower()
    debt_ratio = res.get("debt_ratio", res.get("debt_to_assets"))
    if re.search(r"debt.to.asset|debt ratio|debt.to.income", q) and debt_ratio is not None:
        pct = round(float(debt_ratio) * 100, 1)
        return _result("financial_pulse", "now", f"Your debt-to-assets ratio is about {pct}%.", facts=[pct])
    score = res.get("score", res.get("pulse_score", res.get("overall_score")))
    if score is None:
        return _result("financial_pulse", "now", "I can't compute your financial health score right now.", found=False)
    status = res.get("status") or res.get("label") or res.get("rating")
    return _result("financial_pulse", "now",
                   f"Your financial health score is {round(float(score))}/100" + (f" — {status}." if status else "."),
                   rows=[{k: v for k, v in res.items() if not isinstance(v, (dict, list))}], facts=[round(float(score))])


def monthly_average(db, start, end, label, question: str = "", *, months: int = 6) -> dict:
    """Average monthly spending or income over the last ~6 months — 'what do I spend on average per
    month', 'average monthly income'."""
    from datetime import date as _date, timedelta as _td
    q = (question or "").lower()
    since = _now() - _td(days=months * 30)
    weekly = bool(re.search(r"\b(per week|a week|each week|every week|weekly)\b", q))
    income = bool(re.search(r"\b(income|earn|made|paycheck|deposit)\b", q)) and not re.search(r"\bspend", q)
    cat = None if income else _match_category(q, _known_categories(db))
    merch = None if (income or cat) else _match_merchant(q, _known_merchants(db))
    if cat or merch:
        txns = _spend_q(db).filter(Transaction.date >= since).all()
        if cat:
            txns = [t for t in txns if (t.display_category or "").lower() == cat.lower()]
            what = f"on {cat}"
        else:
            txns = [t for t in txns if t.display_name == merch]
            what = f"at {merch}"
        if not txns:
            return _result("monthly_average", f"{months} months", f"I don't see any spending {what} in the last {months} months.", found=False)
        tot = round(sum(float(t.amount) for t in txns), 2)
        avg = round(tot / months, 2)
        return _result("monthly_average", f"{months} months",
                       f"You spend about {_money(avg)} a month {what}, averaged over the last {months} months ({_money(tot)} total).",
                       rows=[{"target": cat or merch, "monthly_average": avg, "total": tot, "months": months}],
                       facts=[avg, tot, months])
    if income:
        rows = (db.query(Transaction).filter(Transaction.amount < 0, Transaction.is_transfer.is_(False), Transaction.is_refund.is_(False),
                                             Transaction.date >= since).with_entities(Transaction.amount).all())
        tot = sum(-float(a) for (a,) in rows)
        kind = "income"
    else:
        rows = _spend_q(db).filter(Transaction.date >= since).with_entities(Transaction.amount).all()
        tot = sum(float(a) for (a,) in rows) + sum(float(t.amount) for t in _refund_rows(db, since, _now()))
        kind = "spending"
    if not rows:
        return _result("monthly_average", f"{months} months", f"I don't see enough history to average your {kind}.", found=False)
    if weekly:
        wavg = round(tot / (months * 30 / 7), 2)
        return _result("monthly_average", f"{months} months",
                       f"You usually {'bring in' if kind == 'income' else 'spend'} about {_money(wavg)} a week, averaged over the last {months} months.",
                       rows=[{"weekly_average": wavg}], facts=[wavg])
    avg = round(tot / months, 2)
    return _result("monthly_average", f"{months} months",
                   f"Your average monthly {kind} over the last {months} months is about {_money(avg)}.", facts=[avg])


def help_intent(db, start, end, label, question: str = "") -> dict:
    """Greeting / 'what can you do' — a short menu of what Ask Tusk answers (no figures)."""
    ans = ("Hi. Ask me anything about your own numbers: what you spent this month or at a store, your "
           "balances and net worth, what's due, how the budget is doing, your subscriptions, or how your "
           "investments are positioned. I can also leave things out (“spending this month excluding the "
           "mortgage”), sum up last month, read your tax estimate, and try a what-if (“what if I paid an "
           "extra $200 a month on my loans”). I only read — I never change anything.")
    return _result("help", "now", ans, rows=[], facts=[])


def advice_refusal(db, start, end, label, question: str = "") -> dict:
    """'Should I…' questions — Tusk is insight-only, not an advisor. Says so, then offers the relevant
    facts it CAN state (balances, cash flow) so the person can decide."""
    from app.models.account import Account
    accts = db.query(Account).all()
    cash = round(sum(float(a.current_balance or 0) for a in accts if (a.type or "").lower() == "depository"), 2)
    debt = round(sum(float(a.current_balance or 0) for a in accts if (a.type or "").lower() in ("credit", "loan")), 2)
    ans = ("That's a judgment call I'll leave to you — I report, I don't advise. What I can tell you: "
           f"you have about {_money(cash)} in cash accounts and {_money(debt)} in balances owed. "
           "Ask me for any specific figure that would help you decide.")
    return _result("advice", "now", ans, rows=[{"cash": cash, "debt": debt}], facts=[cash, debt])


def affordability(db, start, end, label, question: str = "") -> dict:
    """'Can I afford $X?' — checks the amount against the safe-to-spend estimate (checking − bills due
    before payday − usual spending before payday). An estimate, never a yes/no promise."""
    from app.services.safe_to_spend import compute_safe_to_spend
    q = (question or "").lower()
    m = re.search(r"\$\s*([\d,]+(?:\.\d+)?)\s*(k)?|([\d,]+(?:\.\d+)?)\s*(k|dollars|bucks)\b", q)
    amount = None
    if m:
        raw = (m.group(1) or m.group(3) or "").replace(",", "")
        try:
            amount = float(raw) * (1000 if (m.group(2) or m.group(4)) == "k" else 1)
        except ValueError:
            amount = None
    sts = compute_safe_to_spend(db, today=end)
    safe = round(float(sts.get("safe_to_spend") or 0), 2)
    payday = _fmt_day(sts.get("next_paycheck_date", ""))
    usual = round(float(sts.get("budget_remaining_pro_rata") or 0), 2)
    if amount is None:
        ans = (f"Your safe-to-spend estimate is {_money(safe)} until {payday} — checking cash minus bills due "
               f"and your usual spending before then. Tell me an amount and I'll check it against that.")
        return _result("affordability", "until payday", ans, rows=[sts], facts=[safe])
    remaining = round(safe - amount, 2)
    if amount <= safe:
        verdict = f"Yes, comfortably — that leaves {_money(remaining)} safe to spend until {payday}."
    elif amount <= safe + usual:
        verdict = (f"It's tight. It fits only if you spend {_money(round(amount - safe, 2))} less than usual on "
                   f"everything else before {payday}.")
    else:
        verdict = (f"Not without dipping into bill money or savings — it's {_money(abs(remaining))} more than "
                   f"what's safe to spend before {payday}.")
    ans = f"{verdict} (Safe to spend right now: {_money(safe)}; an estimate, not a guarantee.)"
    return _result("affordability", "until payday", ans, rows=[{"amount": amount, "safe_to_spend": safe, "remaining": remaining}],
                   facts=[amount, safe, abs(remaining), usual, round(amount - safe, 2)])


def next_paycheck(db, start, end, label, question: str = "") -> dict:
    """'When is my next paycheck / payday' — from the household pay calendars
    (services/pay_schedule): says WHOSE check is next when two earners are on
    different schedules."""
    from app.services.pay_schedule import build_income_profile
    from app.services.safe_to_spend import next_paycheck as _np
    d, source = _np(db, end)
    days = (d - end).days
    when = "today" if days == 0 else "tomorrow" if days == 1 else f"in {days} days"
    rows = [{"date": d.isoformat(), "source": source, "days": days}]
    if source == "recurring_income":
        ans = f"Your next paycheck should land around {_fmt_day(d.isoformat())} — {when}, going by your usual deposit rhythm."
        upcoming = build_income_profile(db, end).get("upcoming") or []
        if len({u["key"] for u in upcoming}) > 1:
            first = upcoming[0]
            ans += f" That one is {first['name']} (about {_money(first['amount'])})."
            other = next((u for u in upcoming if u["key"] != first["key"]), None)
            if other:
                ans += f" Then {other['name']} on {_fmt_day(other['date'])} (about {_money(other['amount'])})."
            rows = [{"date": u["date"], "name": u["name"], "amount": u["amount"]} for u in upcoming[:4]]
    else:
        ans = (f"I can't see a regular paycheck pattern in your deposits, so I'm assuming the 1st of next month "
               f"({_fmt_day(d.isoformat())}, {when}).")
    return _result("next_paycheck", "upcoming", ans, rows=rows, facts=[days])


def pay_schedule(db, start, end, label, question: str = "") -> dict:
    """'How often do we get paid' / 'when is my next 3-paycheck month'."""
    from app.services.pay_schedule import build_income_profile
    p = build_income_profile(db, end)
    active = [e for e in p["earners"] if not e["hidden"] and e["status"] != "ended"]
    if not active:
        return _result("pay_schedule", "income", "I can't see a regular paycheck pattern in your deposits yet.",
                       found=False)
    parts = [f"{e['display_name']}: {e['schedule']['label'].lower()}, about {_money(e['per_check'])} a check"
             for e in active]
    ans = "; ".join(parts) + "."
    hh = p["household"]
    ans += f" Every month brings at least {_money(hh['baseline_monthly'])}."
    extra = p["extra_paycheck_months"]
    if extra:
        nxt = extra[0]
        ans += (f" Your next extra-paycheck month is {nxt['label']} (+{_money(nxt['extra_amount'])})")
        if len(extra) > 1:
            ans += f", then {', '.join(m['label'] for m in extra[1:3])}"
        ans += "."
    elif any(e["schedule"]["frequency"] in ("bi-weekly", "weekly") for e in active):
        ans += " No extra-paycheck months in the next year."
    rows = [{"name": e["display_name"], "schedule": e["schedule"]["label"], "per_check": e["per_check"],
             "next": (e["next_paydays"] or [None])[0]} for e in active]
    return _result("pay_schedule", "income", ans, rows=rows,
                   facts=[hh["baseline_monthly"]] + [m["extra_amount"] for m in extra[:3]])


def briefing_read(db, start, end, label, question: str = "") -> dict:
    """'How am I doing / what's new / give me a rundown' — the deterministic proactive read the Ask
    panel greets with: net-worth move, this month's spending pace, the top alert."""
    from app.services import assistant as A
    snap = A.gather_snapshot(db)
    text = A._briefing_text(snap)
    return _result("briefing", "now", text or "Nothing notable to report right now.", rows=[], facts=_all_numbers(snap))


_PAY_NOISE = re.compile(r"\b(did|have|has|was|is|were|i|we|you|pay|paid|paying|payment|payments|autopay|made|posted|"
                        r"gone|go|went|through|clear|cleared|yet|already|the|my|our|a|an|this|last|month|week|year|"
                        r"today|yesterday|bill|bills|for|to|on|in|of|off|it|that)\b|[?.!,']")


def payment_made(db, start, end, label, question: str = "") -> dict:
    """'Did I pay the mortgage this month / has the card payment gone through / did I pay City Power' —
    looks for THAT payment in the ledger inside the window. Says 'Yes' only when what it found is the
    thing that was asked about."""
    q = (question or "").lower()
    if not re.search(r"\b(this month|last month|yesterday|today|week|days|ago|since|in [a-z]+)\b", q):
        start, end = _now().replace(day=1), _now()
        label = "this month"
    txns = (db.query(Transaction).filter(Transaction.date >= start, Transaction.date <= end, Transaction.amount > 0)
            .order_by(Transaction.date.desc()).all())

    def _yes(t):
        amt = round(float(t.amount), 2)
        return _result("payment_made", label,
                       f"Yes — {_money(amt)} to {t.display_name} on {_fmt_day(t.date.isoformat())}.",
                       rows=[{"date": t.date.isoformat(), "merchant": t.display_name, "amount": amt}], facts=[amt])

    def _text(t):
        return f"{t.display_category or ''} {t.display_name or ''} {t.name or ''}"

    kind = pat = None
    if re.search(r"\b(mortgage|home loan|house payment)\b", q):
        kind, pat = "mortgage payment", re.compile(r"mortgage|home loan|lender", re.I)
    elif re.search(r"\b(credit )?cards?\b", q):
        kind, pat = "card payment", re.compile(r"card|autopay|payment", re.I)
    elif re.search(r"\brent\b", q):
        kind, pat = "rent", re.compile(r"\brent\b", re.I)
    if kind:
        hits = [t for t in txns if pat.search(_text(t))]
        if kind == "card payment":
            hits = [t for t in hits if t.is_transfer or re.search(r"payment|autopay", (t.name or "").lower())]
        if not hits:
            return _result("payment_made", label, f"I don't see a {kind} posted {_in(label)} yet.", rows=[], facts=[])
        return _yes(hits[0])

    # Any other bill: the payee has to be the one that was named.
    names = list(dict.fromkeys(t.display_name for t in txns if t.display_name))
    payee = _match_merchant(q, names)
    if payee:
        return _yes(next(t for t in txns if t.display_name == payee))
    subject = " ".join(_PAY_NOISE.sub(" ", re.sub(r"\b(" + _MONTH_WORDS + r")\b", " ", q)).split())
    if not subject:
        return _result("payment_made", label,
                       "Which one? Name the bill or who it goes to — “did I pay the mortgage”, “did I pay City Power”.",
                       found=False)
    # Named a kind of bill ("electric", "internet") rather than a payee: show what was paid in that
    # category and let the person recognise theirs. Never a "Yes" for a payee they didn't name.
    cat = _match_category(subject, _known_categories(db))
    if cat:
        seen, rows = set(), []
        for t in txns:
            if (t.display_category or "").lower() == cat.lower() and not t.is_transfer and t.display_name not in seen:
                seen.add(t.display_name)
                rows.append({"date": t.date.isoformat(), "merchant": t.display_name, "amount": round(float(t.amount), 2)})
        if rows:
            listing = "; ".join(f"{_money(r['amount'])} to {r['merchant']} on {_fmt_day(r['date'])}" for r in rows[:4])
            return _result("payment_made", label,
                           f"I can't tell which payee is your {subject} bill. Paid under {cat} {label}: {listing}.",
                           rows=rows, facts=[r["amount"] for r in rows])
    return _result("payment_made", label,
                   f"I don't see a payment {_in(label)} that I can match to “{subject}”. If it goes by another name on "
                   "your statement, ask with that name.", rows=[], facts=[], found=False)


def unusual_charges(db, start, end, label, question: str = "") -> dict:
    """Anything out of the ordinary in the window — unusually large charges vs a merchant's history,
    possible price hikes on recurring charges, first-time merchants. Same rules as the weekly digest."""
    from app.services.weekly_digest import _notable
    try:
        n = _notable(db, start, end)
    except Exception:  # noqa: BLE001
        n = {"large_transactions": [], "price_hikes": [], "new_merchants": []}
    large, hikes, new = n.get("large_transactions", []), n.get("price_hikes", []), n.get("new_merchants", [])
    large_names = {t["merchant"] for t in large}
    # A one-off big charge at a place you also visit regularly shows up in BOTH lists; keep it once,
    # and a "hike" of several hundred percent is a one-off, not a price change.
    hikes = [h for h in hikes if h["merchant"] not in large_names and h.get("delta_pct", 0) <= 150]
    if not (large or hikes or new):
        return _result("unusual_charges", label, f"Nothing looks out of the ordinary {_in(label)} — no unusually large charges, "
                       "price hikes or first-time merchants.", rows=[], facts=[])
    parts, facts = [], []
    if large:
        t = large[0]
        parts.append(f"{_money(t['amount'])} at {t['merchant']} on {_fmt_day(t['date'])} is well above your usual "
                     f"{_money(t['typical_amount'])} there")
        facts += [t["amount"], t["typical_amount"]]
    if hikes:
        h = hikes[0]
        parts.append(f"{h['merchant']} charged {_money(h['latest_amount'])}, up {round(h['delta_pct'])}% from about "
                     f"{_money(h['typical_amount'])} — a possible price hike")
        facts += [h["latest_amount"], round(h["delta_pct"]), h["typical_amount"]]
    if new:
        names = ", ".join(x["merchant"] for x in new[:3])
        parts.append(f"first-time merchant{'s' if len(new) > 1 else ''}: {names}")
    ans = f"{_in(label)[0].upper()}{_in(label)[1:]}: " + "; ".join(parts) + "."
    return _result("unusual_charges", label, ans, rows=large + hikes + new, facts=facts)


def _amount_in(q: str) -> Optional[float]:
    m = re.search(r"\$\s*([\d,]+(?:\.\d+)?)\s*(k\b)?|\b([\d,]+(?:\.\d+)?)\s*(k|dollars|bucks)\b|\b(\d[\d,]*(?:\.\d+)?)\b", q or "")
    if not m:
        return None
    raw = (m.group(1) or m.group(3) or m.group(5) or "").replace(",", "")
    try:
        return float(raw) * (1000 if (m.group(2) or m.group(4)) == "k" else 1)
    except ValueError:
        return None


def tax_estimate(db, start, end, label, question: str = "") -> dict:
    """Whole-year income tax estimate from the Tax Estimate page — 'what will I owe in April', 'am I
    getting a refund', 'what's my tax bracket'. Uses the wages and withholding saved on that page."""
    from app.routers.tax_estimate import get_tax_estimate
    q = (question or "").lower()
    ym = re.search(r"\b(20\d\d)\b", q)
    year = int(ym.group(1)) if ym else None
    if year is None and re.search(r"\blast year\b", q):
        year = _now().year - 1
    try:
        est = get_tax_estimate(year=year, form=None, what_if=None, db=db)
    except Exception:  # noqa: BLE001 — a year the page can't do, or nothing saved yet
        return _result("tax_estimate", "tax year", "I couldn't work out a tax estimate for that year. Open Tax Estimate to check what's entered.", found=False)
    yr, r = est["year"], est["result"]
    if "wages" in est["needs"]:
        return _result("tax_estimate", str(yr),
                       f"I can't estimate {yr} taxes yet: the Tax Estimate page has no wages or withholding entered for {yr}. "
                       "Add them from your pay stubs or W-2s and I can tell you what you'd owe or get back.", found=False)
    bal = round(float(r["total_balance"]), 2)
    fed, st = round(float(r["federal_balance"]), 2), round(float(r["state_balance"]), 2)
    paid = round(float(r["federal_paid"]) + float(r["state_paid"]), 2)
    total_tax = round(float(r["total_tax"]), 2)
    bracket = round(float(r["bracket_rate"]) * 100)
    side = lambda v: f"{'owe' if v >= 0 else 'get back'} {_money(abs(v))}"   # noqa: E731
    if re.search(r"\b(bracket|marginal|effective)\b", q):
        eff = round(float(r["effective_rate"]) * 100, 1)
        ans = (f"For {yr} your top federal bracket is {bracket}%, and federal tax works out to about {eff}% of your "
               f"total income of {_money(round(float(r['total_income'])))}.")
        facts = [bracket, eff, round(float(r["total_income"]))]
    else:
        lead = "you'd owe about" if bal >= 0 else "you'd get back about"
        ans = (f"For {yr}, the estimate says {lead} {_money(abs(bal))} at filing: federal, {side(fed)}; state, {side(st)}. "
               f"That's {_money(total_tax)} in tax against {_money(paid)} already paid in.")
        facts = [abs(bal), abs(fed), abs(st), total_tax, paid]
        if "withholding" in est["needs"]:
            ans += " No withholding is entered, so this assumes nothing has been paid in yet."
        elif not est.get("year_complete"):
            ans += " The year isn't over, so it only counts what's been entered and earned so far."
    ans += " It's an estimate from the Tax Estimate page, not a filed return."
    return _result("tax_estimate", str(yr), ans, facts=facts + [yr],
                   rows=[{"year": yr, "total_balance": bal, "federal_balance": fed, "state_balance": st,
                          "total_tax": total_tax, "paid": paid, "bracket_pct": bracket}])


def what_if(db, start, end, label, question: str = "") -> dict:
    """'What if I paid an extra $200 a month on my loans / spent $300 less / invested $500 more' —
    runs the What If page's simulation with that one change and reports what moves."""
    import json as _json
    from app.routers.household_plan import what_if as _what_if
    from app.services import plan_inputs
    q = (question or "").lower()
    amt = _amount_in(q)
    levers: dict = {}
    if amt:
        once = not re.search(r"\b(a|per|each|every) month\b|\bmonthly\b", q) and re.search(r"\b(once|one[- ]time|lump|bonus|windfall)\b", q)
        if once:
            pass                                             # one-off events need a date; the page does those
        elif re.search(r"\b(mortgage|loans?|debts?|cards?|principal|pay(ing)? (down|off))\b", q):
            levers = {"extra_debt_payment": amt}
        elif re.search(r"\b(invest\w*|401\(?k\)?|ira|brokerage|contribut\w*)\b", q):
            levers = {"monthly_investing": amt}
        elif re.search(r"\b(spen[dt]\w*|cut|trim|save[ds]?|saving)\b", q):
            more = bool(re.search(r"\b(more|extra|increase|raise[ds]?)\b", q)) and not re.search(r"\b(less|cut|trim|save[ds]?|saving|fewer)\b", q)
            levers = {"monthly_spending_change": amt if more else -amt}
        elif re.search(r"\b(earn\w*|ma[dk]e|income|raise|paid|salary)\b", q):
            levers = {"monthly_income_change": -amt if re.search(r"\b(less|lost|lose|cut)\b", q) else amt}
    saved = plan_inputs.load(db, "what_if")[0] or {}
    if levers:
        payload = {"levers": levers, "assumptions": saved.get("assumptions") or {}}
    else:
        payload = saved
    try:
        res = _what_if(inputs=_json.dumps(payload) if payload else None, db=db)
    except Exception:  # noqa: BLE001
        return _result("what_if", "plan", "I couldn't run that scenario. Open What If to try it there.", found=False)
    years = int(res["assumptions"]["horizon_years"])
    base, diff = res["baseline"], res.get("diff")
    if not diff:
        ans = (f"As things stand, the plan shows a net worth of about {_money(base['end']['net_worth'])} in {years} years"
               + (f", with your loans paid off by {base['debt_free_date']}" if base.get("debt_free_date") else "")
               + ". Give me one monthly change to try — “what if I paid an extra $200 a month on my loans” — "
                 "or open What If for one-time events.")
        return _result("what_if", f"{years} years", ans, facts=[base["end"]["net_worth"], years],
                       rows=[{"net_worth_at_end": base["end"]["net_worth"], "debt_free_date": base.get("debt_free_date")}])
    what = {"extra_debt_payment": "an extra {} a month toward your loans",
            "monthly_investing": "investing {} more a month",
            "monthly_spending_change": "spending {} {} a month",
            "monthly_income_change": "bringing in {} {} a month"}
    if levers:
        k, v = next(iter(levers.items()))
        how = what[k].format(_money(abs(v)), "more" if v > 0 else "less") if "change" in k else what[k].format(_money(v))
    else:
        how = "the changes saved on the What If page"
    nw = diff["net_worth_change_at_end"]
    bits = [f"net worth in {years} years comes out {_money(abs(nw))} {'higher' if nw >= 0 else 'lower'} "
            f"({_money(res['scenario']['end']['net_worth'])} instead of {_money(base['end']['net_worth'])})"]
    facts = [abs(nw), res["scenario"]["end"]["net_worth"], base["end"]["net_worth"], years] + [abs(v) for v in levers.values()]
    sooner = diff.get("debt_free_months_sooner")
    if sooner:
        bits.append(f"your loans are paid off {abs(sooner)} month{'s' if abs(sooner) != 1 else ''} {'sooner' if sooner > 0 else 'later'}")
        facts.append(abs(sooner))
    saved_int = diff.get("interest_saved") or 0
    if abs(saved_int) >= 1:
        bits.append(f"you pay {_money(abs(saved_int))} {'less' if saved_int > 0 else 'more'} in interest")
        facts.append(abs(saved_int))
    ans = (f"With {how}: " + "; ".join(bits) + ". That uses the What If page's assumptions, "
           "so treat it as a projection, not a promise.")
    return _result("what_if", f"{years} years", ans, facts=facts,
                   rows=[{"change": how, **{k: diff.get(k) for k in ("net_worth_change_at_end", "debt_free_months_sooner", "interest_saved")}}])


def monthly_review(db, start, end, label, question: str = "") -> dict:
    """The month in review — 'how was last month', 'anything to review for November': money in and
    out against your usual, what moved most, and how many items want a look on Monthly Review."""
    from app.services import monthly_review as mr, plan_inputs
    q = (question or "").lower()
    today = _now()
    if re.search(r"\b(this month|so far)\b", q):
        year, month = today.year, today.month
    elif re.search(r"\b(" + _MONTH_WORDS + r")\b", q) or re.search(r"\bmonths? ago\b", q):
        year, month = start.year, start.month
    else:
        year, month = mr.default_month(today)
    saved = plan_inputs.load(db, "monthly_review")[0]
    r = mr.compute_monthly_review(db, year, month, today=today, saved=saved)
    name = date(year, month, 1).strftime("%B") + (f" {year}" if year != today.year else "")
    if not r["transaction_count"]:
        return _result("monthly_review", name, f"I don't have any transactions for {name}.", found=False)
    t = r["totals"]
    ans = (f"{name}{' so far' if r['in_progress'] else ''}: {_money(t['income'])} in, {_money(t['spending'])} out, "
           f"{'leaving' if t['net'] >= 0 else 'short by'} {_money(abs(t['net']))}.")
    facts = [t["income"], t["spending"], abs(t["net"])]
    avg = r.get("average")
    if avg and not r["in_progress"]:
        d = round(t["spending"] - avg["spending"], 2)
        if abs(d) >= 1:
            ans += f" Spending was {_money(abs(d))} {'above' if d > 0 else 'below'} your usual {_money(avg['spending'])}."
            facts += [abs(d), avg["spending"]]
    if r["movers"]:
        mv = r["movers"][0]
        ans += f" Biggest mover: {mv['category']}, {_money(abs(mv['change']))} {'more' if mv['change'] > 0 else 'less'} than usual."
        facts.append(abs(mv["change"]))
    words = {"uncategorized": "uncategorized", "duplicates": "possible duplicate", "large": "unusually large",
             "new_merchants": "first-time merchant", "price_changes": "price change", "over_budget": "over-budget category"}
    dismissed = set(((saved or {}).get("dismissed") or {}).get(r["month"]) or [])
    todo = [(len([i for i in items if i["id"] not in dismissed]), words[k]) for k, items in r["checks"].items() if k in words]
    todo = [(n, w) for n, w in todo if n]
    if todo:
        ans += " To look at: " + ", ".join(f"{n} {w}{'' if n == 1 or w == 'uncategorized' else 's'}" for n, w in todo) + ". Monthly Review has the list."
        facts += [n for n, _ in todo]
    else:
        ans += " Nothing is waiting for a look."
    return _result("monthly_review", name, ans, facts=facts,
                   rows=[{"month": r["month"], **t, "to_review": sum(n for n, _ in todo)}])


RETRIEVERS = {
    "help": help_intent,
    "spending_excluding": spending_excluding,
    "unsupported_exclusion": unsupported_exclusion,
    "tax_estimate": tax_estimate,
    "what_if": what_if,
    "monthly_review": monthly_review,
    "briefing": briefing_read,
    "payment_made": payment_made,
    "advice": advice_refusal,
    "affordability": affordability,
    "next_paycheck": next_paycheck,
    "pay_schedule": pay_schedule,
    "unusual_charges": unusual_charges,
    "largest_transactions": largest_transactions,
    "transaction_search": transaction_search,
    "spending_compare": spending_compare,
    "compare": compare,
    "average_spend": average_spend,
    "duplicate_charges": duplicate_charges,
    "home_equity": home_equity,
    "investment_transactions": investment_transactions,
    "day_of_week": day_of_week,
    "financial_pulse": financial_pulse,
    "monthly_average": monthly_average,
    "spending_total": spending_total,
    "top_merchant": top_merchant,
    "top_categories": top_categories,
    "category_spend": category_spend,
    "merchant_spend": merchant_spend,
    "recent_transactions": recent_transactions,
    "income_total": income_total,
    "income_sources": income_sources,
    "cash_flow": cash_flow,
    "cash_flow_forecast": cash_flow_forecast,
    "net_worth": net_worth,
    "net_worth_change": net_worth_change,
    "cash_balance": cash_balance,
    "largest_assets": largest_assets,
    "account_balance": account_balance,
    "accounts_overview": accounts_overview,
    "stale_accounts": stale_accounts,
    "portfolio": portfolio,
    "holdings": holdings,
    "upcoming_bills": upcoming_bills,
    "budget_status": budget_status,
    "budget_category": budget_category,
    "savings_rate": savings_rate,
    "goals": goals,
    "subscriptions": subscriptions,
    "loan_detail": loan_detail,
    "retirement": retirement,
    "trading_tax": trading_tax,
    "business": business_summary,
    "hsa": hsa,
    "agent_status": agent_status,
    "market_signals": market_signals,
}


# ── in-code grounding check ──────────────────────────────────────────────
_NUM_RE = re.compile(r"-?\$?\d[\d,]*(?:\.\d+)?")


def _numbers_in(text: str) -> set[float]:
    out: set[float] = set()
    for m in _NUM_RE.findall(text or ""):
        try:
            out.add(round(abs(float(m.replace("$", "").replace(",", ""))), 2))
        except ValueError:
            pass
    return out


def grounding_ok(text: str, allowed, *, source: Optional[str] = None) -> tuple[bool, Optional[float]]:
    """True iff every figure in `text` is one Python computed, written at the precision shown —
    see services/grounding.py for the rules. With `source`, `text` must also be a faithful rephrase
    of it: no dropped figure, no flipped direction, no yes turned into a no. Returns (ok, reason)."""
    from app.services import grounding
    return grounding.check(text, allowed, source=source)


# ── snapshot numbers (for the open-ended grounding gate) ─────────────────
def _all_numbers(obj) -> list:
    from app.services import grounding
    return grounding.all_numbers(obj)


_REFUSAL = ("I don't have a grounded answer for that one. I can tell you exactly what you spent (by month, "
            "category or store), your balances and net worth, what's due, how your budget is doing, and how "
            "your investments are positioned — try one of those, or ask on the laptop for the full picture.")

from app.services import assistant_persona as persona

_OPEN_SYSTEM = persona.system("""You are given a JSON snapshot of PRE-COMPUTED facts. Answer using
ONLY numbers and names present in the snapshot. If the snapshot doesn't contain what's needed, say
so plainly and name the tab to open.""")


def _refuse(source: str = "refusal", grounded: bool = True) -> dict:
    return {"intent": None, "window": None, "answer": _REFUSAL, "rows": [],
            "found": False, "grounded": grounded, "source": source}


def _open_ended(db, question: str, history: Optional[list]) -> dict:
    """No intent matched. If the local model is on, let it narrate the snapshot — but only accept
    the answer if every figure it states is grounded; otherwise refuse. Never fabricates."""
    from app.services import assistant as A
    from app.services.llm_ollama import LLMUnavailable, ready_client

    client = ready_client()
    if client is None:
        return _refuse()
    snap = A.gather_snapshot(db)
    try:
        text = client.complete(_OPEN_SYSTEM, A._user_prompt(question, snap, history))
    except LLMUnavailable:
        return _refuse()
    except Exception:  # noqa: BLE001 — a real bug, not "the model is off": keep the answer safe, but say so in the log
        _log.exception("Ask Tusk open-ended answer failed")
        return _refuse()
    ok, why = grounding_ok(text, _all_numbers(snap))
    if not ok:
        # the model cited a number it wasn't handed → don't show it, refuse instead
        _log.info("Ask Tusk open-ended answer withheld (ungrounded: %s)", why)
        return _refuse("guarded", grounded=False)
    return {"intent": None, "window": None, "answer": text, "rows": [],
            "found": True, "grounded": True, "source": "ollama"}


_ROUTER_SYSTEM = """You route a personal-finance question to ONE retriever that can answer it. You are
given the QUESTION and a CATALOG of retrievers ("name: what it answers"). Reply with EXACTLY the single
best retriever name from the catalog, or the word NONE if nothing fits. Output only the name."""


def _catalog_text() -> str:
    lines = []
    for name, fn in RETRIEVERS.items():
        doc = (fn.__doc__ or "").strip().split("\n")[0].strip()
        lines.append(f"- {name}: {(doc or name.replace('_', ' '))[:90]}")
    return "\n".join(lines)


def _llm_route(question: str) -> Optional[str]:
    """Safety-net router: when the deterministic keyword router misses, the local model picks the best
    retriever from the catalog. It only chooses WHICH retriever; the numbers still come from that
    retriever deterministically. Returns a valid intent name or None. Never raises; no-op if LLM off."""
    try:
        from app.services.llm_ollama import ready_client
        client = ready_client()
        if client is None:
            return None
        out = client.complete(_ROUTER_SYSTEM, f"QUESTION: {question}\n\nCATALOG:\n{_catalog_text()}")
        tok = (out or "").strip().split()
        cand = tok[0].strip(".,:'\"`") if tok else ""
        return cand if cand in RETRIEVERS else None
    except Exception:  # noqa: BLE001
        return None


def answer(db, question: str, history: Optional[list] = None, *, today: Optional[date] = None) -> dict:
    """Top-level: route → retrieve → grounded answer. Returns
    ``{source, intent, window, answer, rows, found, grounded}``. Never raises on data gaps."""
    global _TODAY
    _TODAY = today or date.today()
    context = " ".join((t or {}).get("text", "") for t in (history or [])[-4:]) if history else ""
    intent = route(question, context)
    # Learned routing override from an APPROVED thumbs-down correction wins over the keyword router,
    # so a question the user previously corrected routes to the right retriever from then on.
    try:
        from app.services import assistant_feedback as _fb
        _ov = _fb.learned_override(question)
        if _ov and _ov in RETRIEVERS:
            intent = _ov
    except Exception:  # noqa: BLE001
        pass
    # Last deterministic attempt before giving up: does the question name a security the user holds?
    # Catches bare-ticker questions ("how's NVDA doing") that have no other investment keyword.
    if not intent:
        try:
            if _names_held_security(db, question):
                intent = "holdings"
        except Exception:  # noqa: BLE001
            pass
    # SAFETY-NET ROUTER: the keyword ladder can't anticipate every phrasing. When it misses, let the
    # local model pick a retriever from the catalog. It only chooses WHICH retriever — every number
    # still comes from that retriever deterministically. (No-op when the model is off.)
    if not intent:
        intent = _llm_route(question)
    if intent and intent in RETRIEVERS:
        start, end, label = parse_window(question, today)
        r = RETRIEVERS[intent](db, start, end, label, question)
        r["source"] = "retrieval"
        if r.get("found"):
            r["answer"] = _maybe_rephrase(question, r["answer"], r.get("facts") or [])
        return r
    return _open_ended(db, question, history)


_REPHRASE_SYSTEM = persona.system("""TASK: rephrase the given finance answer in your voice, for being
read ALOUD. Keep EVERY number, name, ticker, and date EXACTLY as given; add no new figures; don't
change the meaning; 1–2 short sentences. Return only the rephrased sentence.""")


def _maybe_rephrase(question: str, deterministic: str, facts: list) -> str:
    """Optionally have the LLM make the deterministic answer more natural — but ACCEPT it only if it
    stays grounded (every figure still matches the retrieved facts). On any doubt, keep the exact
    deterministic answer. Natural phrasing must never cost accuracy."""
    try:
        from app.services.llm_ollama import ready_client
        client = ready_client()
        if client is None:
            return deterministic
        cand = client.complete(_REPHRASE_SYSTEM, f"Rephrase this, keeping all numbers/names/dates exactly:\n{deterministic}")
    except Exception:  # noqa: BLE001
        return deterministic
    cand = (cand or "").strip()
    if not cand:
        return deterministic
    # the rephrase may only use figures that were in the deterministic answer (its own numbers)
    ok, _bad = grounding_ok(cand, [], source=deterministic)
    return cand if ok else deterministic


def _is_num(x) -> bool:
    return isinstance(x, (int, float)) and not isinstance(x, bool)
