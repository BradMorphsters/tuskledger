"""The connected what-if plan: the month-by-month simulator and the endpoint
that feeds it. All numbers are made up."""
from __future__ import annotations

import datetime as dt
import json

import pytest
from fastapi.testclient import TestClient

from app.database import get_db
from app.main import app
from app.models import Account, ManualAsset, SavingsGoal, Transaction
from app.services import household_plan as hp

START = dt.date(2026, 1, 15)
FLAT = {"investment_return": 0, "cash_yield": 0, "income_growth": 0, "inflation": 0, "home_growth": 0, "cash_floor": 0}


def run(start=None, flows=None, levers=None, months=24, **assumptions):
    start = {"cash": 10000, "investments": 0, "other_assets": 0, "other_debts": 0, "debts": [], "goals": [],
             **(start or {})}
    flows = {"income": 5000, "spending": 4000, "contributions": 0, **(flows or {})}
    return hp.simulate(start, flows, {**FLAT, **assumptions}, levers, months, START)


def test_month_labels_roll_over_the_year():
    assert hp.month_label(START, 0) == "2026-01"
    assert hp.month_label(START, 11) == "2026-12"
    assert hp.month_label(START, 12) == "2027-01"


def test_surplus_piles_up_in_cash():
    r = run()
    assert r["monthly_surplus_now"] == 1000
    assert r["series"][0] == {"month": 0, "date": "2026-01", "cash": 10000, "investments": 0, "debt": 0,
                              "net_worth": 10000}
    assert r["end"]["cash"] == 34000 and r["end"]["net_worth"] == 34000
    assert len(r["series"]) == 25


def test_growth_rates_compound_to_the_annual_figure():
    r = run({"cash": 0, "investments": 1000, "other_assets": 2000}, {"income": 0, "spending": 0}, months=12,
            investment_return=0.06, home_growth=0.03)
    assert r["end"]["investments"] == 1060
    assert r["end"]["net_worth"] == 1060 + 2060


def test_income_and_prices_step_up_each_year():
    r = run({"cash": 0}, {"income": 1000, "spending": 0}, months=24, income_growth=0.10)
    assert r["end"]["cash"] == 12 * 1000 + 12 * 1100
    r = run({"cash": 100000}, {"income": 0, "spending": 1000}, months=24, inflation=0.10)
    assert r["end"]["cash"] == 100000 - 12000 - 13200


def test_contributions_go_to_investments_without_touching_cash():
    r = run(flows={"contributions": 500}, months=12)
    assert r["end"]["investments"] == 6000 and r["end"]["cash"] == 22000


def test_loan_amortizes_and_reports_its_payoff():
    loan = {"id": "acct-1", "name": "Car", "balance": 1200, "rate": 0.0, "payment": 100}
    r = run({"debts": [loan]})
    assert r["debts"][0]["paid_off_month"] == 12 and r["debt_free_date"] == "2027-01"
    assert r["monthly_surplus_now"] == 900
    # 12 months at 900, then the payment is back in the surplus.
    assert r["end"]["cash"] == 10000 + 12 * 900 + 12 * 1000
    with_interest = run({"debts": [{**loan, "rate": 0.12}]})
    assert with_interest["debts"][0]["paid_off_month"] == 13
    balance, interest = 1200.0, 0.0
    while balance > 0.005:
        charge = balance * 0.01
        interest += charge
        balance += charge - min(100, balance + charge)
    assert with_interest["interest_paid"] == pytest.approx(interest, abs=0.01)


def test_loans_are_followed_past_the_horizon():
    loan = {"id": "acct-1", "name": "Mortgage", "balance": 36000, "rate": 0.0, "payment": 1000}
    r = run({"debts": [loan]}, months=12)
    assert r["debts"][0]["paid_off_month"] == 36 and r["debts"][0]["within_horizon"] is False
    assert r["debt_free_date"] == "2029-01"
    assert r["end"]["debt"] == 24000 and len(r["series"]) == 13


def test_a_payment_that_only_covers_interest_is_flagged():
    r = run({"debts": [{"id": "a", "name": "Stuck", "balance": 10000, "rate": 0.12, "payment": 100}]})
    assert r["debts"][0]["never_shrinks"] is True and r["debt_free_month"] is None


def test_extra_payment_goes_to_the_highest_rate_first():
    debts = [{"id": "low", "name": "Low", "balance": 5000, "rate": 0.03, "payment": 100},
             {"id": "high", "name": "High", "balance": 5000, "rate": 0.09, "payment": 100}]
    base = run({"debts": debts}, months=120)
    more = run({"debts": debts}, {}, {"extra_debt_payment": 400}, months=120)
    by = lambda r: {d["id"]: d["paid_off_month"] for d in r["debts"]}   # noqa: E731
    assert by(more)["high"] < by(more)["low"] < by(base)["low"]
    assert more["interest_paid"] < base["interest_paid"]
    assert more["extra_paid"] > 0 and more["monthly_surplus_now"] == base["monthly_surplus_now"] - 400


def test_extra_payment_stops_when_the_loans_are_gone():
    debts = [{"id": "a", "name": "A", "balance": 1000, "rate": 0, "payment": 100}]
    r = run({"debts": debts}, levers={"extra_debt_payment": 5000}, months=6)
    assert r["debts"][0]["paid_off_month"] == 1 and r["extra_paid"] == 900
    assert r["end"]["cash"] == 10000 - 1000 + 6 * 1000


def test_one_time_amounts_land_in_their_month():
    r = run(levers={"one_time": [{"label": "roof", "amount": -15000, "month": 3},
                                 {"label": "bonus", "amount": 2000, "month": 0}]}, cash_floor=5000)
    assert r["series"][1]["cash"] == 13000 and r["series"][3]["cash"] == 0
    assert r["cash_low"] == {"amount": 0.0, "month": 3, "date": "2026-04"}
    assert r["below_floor_date"] == "2026-04"
    assert run(cash_floor=5000)["below_floor_month"] is None


def test_spending_and_income_levers():
    assert run(levers={"monthly_spending_change": -500})["monthly_surplus_now"] == 1500
    assert run(levers={"monthly_income_change": 250})["monthly_surplus_now"] == 1250
    r = run(levers={"monthly_investing": 600}, months=10)
    assert r["end"]["investments"] == 6000 and r["end"]["cash"] == 14000


def test_goals_fill_in_date_order_from_new_cash():
    goals = [{"id": 2, "name": "Trip", "remaining": 3000, "target_date": "2026-12-01"},
             {"id": 1, "name": "Cushion", "remaining": 2000, "target_date": "2026-03-01"},
             {"id": 3, "name": "Someday", "remaining": 1000, "target_date": None},
             {"id": 4, "name": "Done", "remaining": 0, "target_date": None}]
    r = run({"goals": goals})
    got = {g["name"]: (g["reached_month"], g["on_time"]) for g in r["goals"]}
    assert got == {"Cushion": (2, True), "Trip": (5, True), "Someday": (6, None), "Done": (6, None)}
    assert [g["name"] for g in r["goals"]][:2] == ["Cushion", "Trip"]
    late = run({"goals": goals}, {"income": 4200})
    assert {g["name"]: g["on_time"] for g in late["goals"]}["Cushion"] is False


def test_compare_reports_what_moved():
    start = {"cash": 10000, "investments": 0, "other_assets": 0, "other_debts": 0,
             "debts": [{"id": "a", "name": "Loan", "balance": 12000, "rate": 0.06, "payment": 500}],
             "goals": [{"id": 1, "name": "Cushion", "remaining": 6000, "target_date": None}]}
    flows = {"income": 5000, "spending": 4000, "contributions": 0}
    same = hp.compare(start, flows, FLAT, {"extra_debt_payment": 0, "one_time": []}, 24, START)
    assert same["scenario"] is None and same["diff"] is None
    r = hp.compare(start, flows, FLAT, {"extra_debt_payment": 500}, 36, START)
    d = r["diff"]
    assert d["debt_free_months_sooner"] > 0 and d["interest_saved"] > 0
    assert d["net_worth_change_at_end"] == pytest.approx(d["interest_saved"], abs=2)
    assert d["goals"][0]["months_sooner"] < 0          # the cushion waits for the loan
    assert d["milestones"][0]["years"] == 1


def test_horizon_is_capped():
    assert run(months=10_000)["months"] == hp.MAX_MONTHS


# ─── Endpoint ────────────────────────────────────────────────────────────

@pytest.fixture()
def client(db):
    app.dependency_overrides[get_db] = lambda: db
    try:
        yield TestClient(app)
    finally:
        app.dependency_overrides.clear()


def _seed(db):
    today = dt.date.today()
    checking = Account(name="Checking", type="depository", subtype="checking", current_balance=8000)
    closed = Account(name="Old", type="depository", subtype="checking", current_balance=999, status="closed")
    broker = Account(name="Brokerage", type="investment", subtype="brokerage", current_balance=50000)
    card = Account(name="Card", type="credit", subtype="credit card", current_balance=1500)
    db.add_all([checking, closed, broker, card])
    db.flush()
    db.add_all([
        ManualAsset(name="Home", side="asset", type="real_estate", current_value=300000),
        ManualAsset(name="Family loan", side="liability", type="personal_loan", current_value=4000),
        SavingsGoal(name="Cushion", target_amount=12000, manual_current_amount=2000,
                    target_date=today + dt.timedelta(days=400)),
    ])
    for back in range(1, 7):
        day = today - dt.timedelta(days=30 * back)
        db.add_all([
            Transaction(account_id=checking.id, name="Payroll", amount=-6000.0, date=day, category="Income"),
            Transaction(account_id=checking.id, name="Groceries", amount=3000.0, date=day, category="Food & Dining"),
            Transaction(account_id=checking.id, name="Card payment", amount=900.0, date=day, is_transfer=True),
            Transaction(account_id=checking.id, name="Return", amount=-100.0, date=day, category="Shopping",
                        is_refund=True),
        ])
    db.commit()


def _get(client, inputs=None):
    r = client.get("/api/plan/what-if", params={"inputs": json.dumps(inputs)} if inputs else {})
    assert r.status_code == 200, r.text
    return r.json()


def test_endpoint_starts_from_todays_books(client, db):
    _seed(db)
    body = _get(client)
    s = body["start"]
    assert s["cash"] == 8000 and s["investments"] == 50000 and s["other_assets"] == 300000
    assert s["credit_cards"] == 1500
    assert s["loans_without_terms"][0]["balance"] == 4000 and s["other_debts"] == 5500
    assert s["goals"][0]["remaining"] == 10000
    # Six months of history: 6,000 in and 2,900 out a month, give or take the day count.
    assert s["average_income"] == pytest.approx(6000, rel=0.15)
    assert s["average_spending"] == pytest.approx(2900, rel=0.15)
    assert body["scenario"] is None and body["diff"] is None
    assert body["baseline"]["series"][0]["net_worth"] == 8000 + 50000 + 300000 - 5500
    assert body["assumptions"]["months"] == 120


def test_endpoint_runs_the_levers_and_typed_assumptions(client, db):
    _seed(db)
    inputs = {"levers": {"one_time": [{"label": "Car", "amount": -5000, "month": 2}]},
              "assumptions": {"horizon_years": 2, "monthly_income": 5000, "monthly_spending": 4000,
                              "investment_return": 0, "cash_yield": 0, "income_growth": 0, "inflation": 0,
                              "home_growth": 0, "cash_floor": 6000}}
    body = _get(client, inputs)
    assert body["flows"]["income"] == 5000 and body["flows"]["spending"] == 4000
    assert body["scenario"]["end"]["cash"] == 8000 + 24 * 1000 - 5000
    assert body["diff"]["net_worth_change_at_end"] == -5000
    assert body["scenario"]["below_floor_date"] is not None and body["baseline"]["below_floor_date"] is None


def test_endpoint_uses_saved_inputs_and_retirement_ages(client, db):
    _seed(db)
    assert client.put("/api/settings/plan-inputs/what_if",
                      json={"levers": {"monthly_investing": 300}, "assumptions": {"horizon_years": 30}}
                      ).status_code == 200
    assert client.put("/api/settings/plan-inputs/retirement",
                      json={"current_age": 40, "retirement_age": 60, "annual_contribution": 12000}
                      ).status_code == 200
    body = _get(client)
    assert body["levers"]["monthly_investing"] == 300 and body["flows"]["contributions"] == 1000
    at = body["at_retirement"]
    assert at["age"] == 60 and at["scenario_investments"] > at["baseline_investments"]


@pytest.mark.parametrize("inputs", [
    "{", json.dumps({"levers": {"extra_debt_payment": -5}}), json.dumps({"assumptions": {"horizon_years": 99}}),
    json.dumps({"levers": {"one_time": [{"amount": 1, "month": 9999}]}}), json.dumps({"other": 1}),
])
def test_endpoint_refuses_bad_input(client, inputs):
    assert client.get("/api/plan/what-if", params={"inputs": inputs}).status_code == 422


def test_empty_books_still_answer(client):
    body = _get(client)
    assert body["baseline"]["end"]["net_worth"] == 0 and body["start"]["average_days"] == 0
