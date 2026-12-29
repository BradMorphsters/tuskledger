"""Fixes from the whole-app test of 2026-12-29.

Each test pins one thing that test caught: a number that was wrong on real
data, an AI answer that was withheld or let through wrongly, or a false alarm.
"""
from __future__ import annotations

import datetime
from types import SimpleNamespace

import pytest

from app.routers import household_plan
from app.services import assistant_retrieval as ret, grounding, weekly_digest as wd
from app.services.merchant_normalizer import same_merchant_key
from tests.test_ask_common_questions import TODAY, ask, household  # noqa: F401  (fixture)


# ── the number check ─────────────────────────────────────────────────────
BUNDLE = {
    "stale_count": 2, "total_spending_dollars": 10234.56, "payments": 1,
    "stale_accounts": [{"account": "Pat's State 457", "days_stale": 45}],
    "scope_note": "401(k) / 403(b) / 457 payroll deferrals never pass through a bank account.",
}


@pytest.mark.parametrize("text", [
    "2 accounts are overdue, and the oldest is Pat's State 457 at 45 days.",
    "That leaves out 401(k), 403(b) and 457 payroll deferrals.",
    "A 457(b) or a 457 plan isn't counted.",
])
def test_a_plan_or_account_name_is_not_an_invented_number(text):
    assert grounding.check(text, grounding.all_numbers(BUNDLE)) == (True, None)


@pytest.mark.parametrize("text", ["You saved $457 this month.", "Spending is up 457%."])
def test_a_number_from_a_name_cannot_become_an_amount(text):
    assert grounding.check(text, grounding.all_numbers(BUNDLE))[0] is False


def test_a_garbled_amount_is_refused_even_when_its_pieces_match():
    ok, why = grounding.check("That is 1 payment out of your $1,0234.56 total.", grounding.all_numbers(BUNDLE))
    assert ok is False and "garbled" in why
    assert grounding.check("On Dec 1, 2026 it was 1 payment of $10,234.56.", grounding.all_numbers(BUNDLE))[0]


# ── Monthly Review and Weekly Digest alarms ──────────────────────────────
def test_two_spellings_are_one_merchant():
    assert same_merchant_key("US Postal Service") == same_merchant_key("U.S. Postal Service")
    assert same_merchant_key("Costco") != same_merchant_key("Costco Gas")


def test_large_means_above_nearly_everything_paid_there_before():
    orders = [10, 15, 20, 30, 30, 30, 45, 100, 160, 250]          # a store with a wide range
    assert wd.is_large(120, orders) is None                    # twice the median, still ordinary here
    assert wd.is_large(300, orders) == 30
    assert wd.is_large(90, [40, 41, 42]) == 41                    # a steady bill that doubled
    assert wd.is_large(90, [40, 41]) is None                      # too little history to say


# ── What If's normal pay ─────────────────────────────────────────────────
def _deposit(amount, day=1):
    return SimpleNamespace(amount=-amount, date=datetime.date(2026, 1, day), name="PAYROLL", merchant_name=None)


def test_a_bonus_is_left_out_of_normal_pay():
    paychecks = [_deposit(a, i + 1) for i, a in enumerate([2000, 2050, 3500, 3550, 2000, 3600, 2025, 3550])]
    bonus = _deposit(20000, 20)
    assert household_plan._one_off_deposits(paychecks + [bonus]) == [bonus]
    assert household_plan._one_off_deposits(paychecks) == []
    assert household_plan._one_off_deposits([_deposit(2000), bonus]) == []      # too few deposits to know what usual is


def test_a_regular_paycheck_is_never_a_bonus_however_small_the_other_deposits():
    """One earner's larger paycheck beside many small deposits: it repeats, so it is pay."""
    small = [_deposit(a, i + 1) for i, a in enumerate([100, 500, 510, 105, 505, 102, 515, 104])]
    big = [_deposit(2500, d) for d in (7, 21)]
    assert household_plan._one_off_deposits(small + big) == []
    bonus = _deposit(12000, 20)
    assert household_plan._one_off_deposits(small + big + [bonus]) == [bonus]


# ── Ask Tusk ─────────────────────────────────────────────────────────────
def test_excluding_a_store_keeps_the_category_that_was_asked_about(household):
    r = ask(household, "how much did I spend on shopping this month excluding Mega Mart")
    assert r["intent"] == "spending_excluding" and r["found"]
    assert "$719.98 on Shopping" in r["answer"] and "$784.98" in r["answer"] and "$65" in r["answer"]
    assert "$3,140.97" not in r["answer"]                         # not the whole month's spending


@pytest.mark.parametrize("q", ["when will I be debt free", "when will I be out of debt", "when is the mortgage paid off"])
def test_payoff_questions_reach_the_loans_not_the_paycheck(household, q):
    assert ret.route(q) == "loan_detail"
    assert "paid off around" in ask(household, q)["answer"]


def test_when_do_i_get_paid_is_still_about_pay():
    assert ret.route("when do i get paid") == "next_paycheck"
