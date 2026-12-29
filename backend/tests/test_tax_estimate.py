"""Whole-year tax estimate: the calculator's lines and the endpoint that
gathers its inputs. All numbers are made up."""
from __future__ import annotations

import datetime as dt
import json

import pytest
from fastapi.testclient import TestClient

from app.database import get_db
from app.main import app
from app.models import Account, Business, InvestmentTransaction, Transaction
from app.routers.tax_estimate import default_year
from app.services import tax_estimate as te

YEAR = 2026


def est(**inputs):
    return te.estimate({"year": YEAR, "filing": "mfj", **inputs})


# ─── Brackets ────────────────────────────────────────────────────────────

def test_bracket_tax_walks_each_bracket():
    tops = te.YEARS[2026]["brackets"]["mfj"]
    assert te.bracket_tax(0, tops) == 0
    assert te.bracket_tax(24800, tops) == pytest.approx(2480)
    assert te.bracket_tax(100800, tops) == pytest.approx(2480 + 76000 * 0.12)
    assert te.bracket_tax(150000, tops) == pytest.approx(2480 + 9120 + 49200 * 0.22)
    assert te.bracket_rate(150000, tops) == 0.22
    assert te.bracket_rate(1_000_000, tops) == 0.37


def test_wages_only_household():
    r = est(wages=150000, federal_withheld=15000)
    assert r["agi"] == 150000
    assert r["taxable_income"] == 150000 - 32200
    # 117,800 taxable: 2,480 + 9,120 + 17,000 at 22%
    assert r["federal_tax"] == pytest.approx(2480 + 9120 + 17000 * 0.22)
    assert r["federal_balance"] == pytest.approx(r["federal_tax"] - 15000)
    assert r["bracket_rate"] == 0.22
    assert r["notes"] == []


def test_single_and_head_of_household_use_their_own_tables():
    single = te.estimate({"year": YEAR, "filing": "single", "wages": 80000})
    hoh = te.estimate({"year": YEAR, "filing": "hoh", "wages": 80000})
    assert single["standard_deduction"] == 16100 and hoh["standard_deduction"] == 24150
    assert single["federal_tax"] > hoh["federal_tax"] > est(wages=80000)["federal_tax"]


def test_2025_figures_differ_from_2026():
    a = te.estimate({"year": 2025, "filing": "mfj", "wages": 150000})
    assert a["standard_deduction"] == 31500 and a["figures_year"] == 2025
    assert a["federal_tax"] > est(wages=150000)["federal_tax"]


def test_unknown_year_falls_back_and_says_so():
    r = te.estimate({"year": 2031, "filing": "mfj", "wages": 100000})
    assert r["figures_year"] == 2026
    assert any("2031" in n for n in r["notes"])


# ─── Capital gains ───────────────────────────────────────────────────────

def test_long_term_gain_fills_the_zero_band_first():
    # Ordinary taxable 50,000; the 0% band runs to 98,900.
    r = est(wages=82200, lt_net=60000)
    assert r["ordinary_taxable"] == 50000
    assert r["preferential_at_zero"] == 48900
    assert r["preferential_at_fifteen"] == 11100
    assert r["preferential_tax"] == pytest.approx(11100 * 0.15)


def test_short_term_gain_is_ordinary_income():
    r = est(wages=100000, st_net=10000)
    assert r["preferential_income"] == 0
    assert r["taxable_income"] == 110000 - 32200


def test_short_term_loss_eats_long_term_gain():
    r = est(wages=100000, st_net=-4000, lt_net=10000)
    assert r["capital_gain_in_income"] == 6000
    assert r["preferential_income"] == 6000


def test_net_loss_is_capped_at_3000_and_the_rest_carries():
    r = est(wages=100000, st_net=-10000, lt_net=2000)
    assert r["capital_gain_in_income"] == -3000
    assert r["capital_loss_carryover_st"] == 5000 and r["capital_loss_carryover_lt"] == 0
    r = est(wages=100000, st_net=-1000, lt_net=-9000)
    assert r["capital_loss_carryover_st"] == 0 and r["capital_loss_carryover_lt"] == 7000


def test_loss_carried_in_offsets_this_years_gain():
    r = est(wages=100000, lt_net=8000, carryover_lt=5000)
    assert r["capital_gain_in_income"] == 3000
    r = est(wages=100000, lt_net=8000, carryover_st=20000)
    assert r["capital_gain_in_income"] == -3000 and r["capital_loss_carryover_st"] == 9000


def test_qualified_dividends_get_the_long_term_rates():
    plain = est(wages=200000, ordinary_dividends=5000)
    qualified = est(wages=200000, ordinary_dividends=5000, qualified_dividends=5000)
    assert plain["agi"] == qualified["agi"] == 205000
    assert plain["federal_tax"] - qualified["federal_tax"] == pytest.approx(5000 * (0.22 - 0.15))


# ─── Other taxes, deductions and credits ─────────────────────────────────

def test_self_employment_tax_and_its_deductions():
    r = est(wages=100000, business_profit=20000)
    base = 20000 * 0.9235
    assert r["self_employment_tax"] == pytest.approx(base * 0.153, abs=0.01)
    assert r["half_se_tax_deduction"] == pytest.approx(base * 0.153 / 2, abs=0.01)
    assert r["qbi_deduction"] == pytest.approx(0.20 * (20000 - base * 0.153 / 2), abs=0.01)
    assert est(business_profit=300)["self_employment_tax"] == 0


def test_business_loss_lowers_income_without_se_tax():
    r = est(wages=100000, business_profit=-5000)
    assert r["agi"] == 95000 and r["self_employment_tax"] == 0 and r["qbi_deduction"] == 0


def test_niit_applies_only_above_the_threshold():
    assert est(wages=200000, interest=10000)["niit"] == 0
    r = est(wages=260000, interest=10000)
    assert r["niit"] == pytest.approx(0.038 * 10000)
    r = est(wages=245000, interest=10000)
    assert r["niit"] == pytest.approx(0.038 * 5000)


def test_additional_medicare_tax():
    r = est(wages=300000)
    assert r["additional_medicare_tax"] == pytest.approx(0.009 * 50000)
    assert any("Additional Medicare" in n for n in r["notes"])


def test_child_credit_and_its_phase_out():
    none, two = est(wages=150000), est(wages=150000, children=2)
    assert none["federal_tax"] - two["federal_tax"] == pytest.approx(4400)
    high = est(wages=410000, children=1)
    assert high["credits"] == pytest.approx(2200 - 50 * 10)
    low = est(wages=30000, children=3)
    assert low["credits"] == low["income_tax"] and low["federal_tax"] == 0
    assert any("refundable" in n for n in low["notes"])


def test_itemizing_only_when_larger():
    assert est(wages=150000, itemized_deductions=20000)["itemizing"] is False
    r = est(wages=150000, itemized_deductions=40000)
    assert r["itemizing"] is True and r["taxable_income"] == 110000


def test_student_loan_interest_phases_out():
    assert est(wages=150000, student_loan_interest=4000)["student_loan_deduction"] == 2500
    assert est(wages=190000, student_loan_interest=2500)["student_loan_deduction"] == pytest.approx(1250)
    assert est(wages=210000, student_loan_interest=2500)["student_loan_deduction"] == 0


def test_state_tax_is_a_flat_rate_on_agi_less_subtractions():
    r = est(wages=100000, state_rate=0.0425, state_subtractions=10000, state_withheld=3000)
    assert r["state_tax"] == pytest.approx(90000 * 0.0425)
    assert r["state_balance"] == pytest.approx(90000 * 0.0425 - 3000)
    assert r["state_rate"] == 0.0425


# ─── Safe harbor, marginal rates and what-ifs ────────────────────────────

def test_safe_harbor():
    tax = est(wages=150000)["federal_tax"]
    assert est(wages=150000, federal_withheld=tax - 500)["safe_harbor"]["reason"] == "under_floor"
    assert est(wages=150000, federal_withheld=tax * 0.92)["safe_harbor"]["reason"] == "ninety_percent"
    short = est(wages=150000, federal_withheld=tax * 0.5)["safe_harbor"]
    assert short["status"] == "short" and short["shortfall"] == pytest.approx(tax * 0.4, abs=0.01)
    # Paying last year's tax in full is enough...
    prior = est(wages=150000, federal_withheld=tax * 0.5, prior_year_tax=tax * 0.5, prior_year_agi=100000)
    assert prior["safe_harbor"] == {**prior["safe_harbor"], "status": "safe", "reason": "prior_year"}
    # ...unless last year's income was over $150,000: then it takes 110%.
    high = est(wages=150000, federal_withheld=tax * 0.5, prior_year_tax=tax * 0.5, prior_year_agi=160000)
    assert high["safe_harbor"]["status"] == "short"
    assert high["safe_harbor"]["required"] == pytest.approx(tax * 0.55, abs=0.01)


def test_marginal_rates_include_state():
    r = est(wages=150000, state_rate=0.05)
    assert r["marginal_rate_ordinary"] == pytest.approx(0.27)
    assert r["marginal_rate_long_term"] == pytest.approx(0.20)


def test_what_if_reports_the_difference():
    r = te.estimate({"year": YEAR, "filing": "mfj", "wages": 150000, "state_rate": 0.04},
                    {"sell_long_term_gain": 10000})
    w = r["what_if"]
    assert w["change_in_federal_tax"] == pytest.approx(1500)
    assert w["change_in_state_tax"] == pytest.approx(400)
    assert w["change_in_balance"] == pytest.approx(1900)
    r = te.estimate({"year": YEAR, "filing": "mfj", "wages": 150000}, {"pretax_contribution": 5000})
    assert r["what_if"]["change_in_federal_tax"] == pytest.approx(-1100)
    r = te.estimate({"year": YEAR, "filing": "mfj", "wages": 150000}, {"extra_payment": 2000})
    assert r["what_if"]["change_in_total_tax"] == 0 and r["what_if"]["change_in_balance"] == -2000
    assert "what_if" not in te.estimate({"year": YEAR, "wages": 1}, {"extra_income": 0})


def test_harvesting_a_loss_past_the_limit_carries_over():
    r = te.estimate({"year": YEAR, "filing": "mfj", "wages": 150000}, {"sell_short_term_gain": -8000})
    assert r["what_if"]["change_in_federal_tax"] == pytest.approx(-3000 * 0.22)
    assert r["what_if"]["capital_loss_carryover_st"] == 5000


def test_junk_inputs_count_as_zero():
    r = te.estimate({"year": YEAR, "filing": "nope", "wages": "abc", "interest": None, "children": float("nan")})
    assert r["filing"] == "mfj" and r["total_income"] == 0 and r["federal_tax"] == 0


# ─── Endpoint ────────────────────────────────────────────────────────────

@pytest.fixture()
def client(db):
    app.dependency_overrides[get_db] = lambda: db
    try:
        yield TestClient(app)
    finally:
        app.dependency_overrides.clear()


def _get(client, **params):
    r = client.get("/api/tax/estimate", params=params)
    assert r.status_code == 200, r.text
    return r.json()


def _seed(db):
    bank = Account(name="Checking", type="depository", subtype="checking", current_balance=5000)
    broker = Account(name="Brokerage", type="investment", subtype="brokerage", tax_bucket="taxable")
    ira = Account(name="IRA", type="investment", subtype="ira", tax_bucket="tax_deferred")
    biz = Business(name="Side Work")
    db.add_all([bank, broker, ira, biz])
    db.flush()
    day = dt.date(YEAR, 6, 15)
    db.add_all([
        Transaction(account_id=bank.id, name="INTEREST PAYMENT", amount=-40.0, date=day, category="Income"),
        Transaction(account_id=bank.id, name="Dividend Earned", amount=-10.0, date=day, category="Income"),
        Transaction(account_id=bank.id, name="Payroll", amount=-3000.0, date=day, category="Income"),
        Transaction(account_id=bank.id, name="INTEREST PAYMENT", amount=-99.0, date=dt.date(YEAR - 1, 6, 15)),
        Transaction(account_id=bank.id, name="Client", amount=-6000.0, date=day, business_id=biz.id),
        Transaction(account_id=bank.id, name="Supplies", amount=1000.0, date=day, business_id=biz.id),
        InvestmentTransaction(plaid_investment_transaction_id="d1", account_id=broker.id, date=day,
                              type="cash", subtype="dividend", amount=-120.0),
        InvestmentTransaction(plaid_investment_transaction_id="d2", account_id=ira.id, date=day,
                              type="cash", subtype="dividend", amount=-500.0),
    ])
    db.commit()


def test_endpoint_fills_in_what_the_app_knows(client, db):
    _seed(db)
    body = _get(client, year=YEAR)
    assert body["detected"]["interest"] == 50.0
    assert body["detected"]["ordinary_dividends"] == 120.0      # the IRA's doesn't count
    assert body["detected"]["business_profit"] == 5000.0
    assert body["sources"]["interest"] == "app" and body["sources"]["st_net"] == "app"
    assert body["inputs"]["state_rate"] == pytest.approx(0.0425)
    assert body["needs"] == ["wages"]
    assert body["result"]["total_income"] == pytest.approx(5170.0)


def test_endpoint_needs_wages_first(client, db):
    assert _get(client, year=YEAR)["needs"] == ["wages"]
    form = {"earners": [{"label": "Job", "wages": 90000}]}
    assert _get(client, year=YEAR, form=json.dumps(form))["needs"] == ["withholding"]


def test_entered_values_win_over_detected(client, db):
    _seed(db)
    form = {"filing": "single", "interest": 7, "business_profit": 0,
            "earners": [{"label": "A", "wages": 60000, "federal_withheld": 6000, "state_withheld": 2000},
                        {"label": "B", "wages": 40000, "federal_withheld": 4000}],
            "state_rate": 5}
    body = _get(client, year=YEAR, form=json.dumps(form))
    assert body["inputs"]["wages"] == 100000 and body["inputs"]["federal_withheld"] == 10000
    assert body["inputs"]["interest"] == 7 and body["sources"]["interest"] == "entered"
    assert body["sources"]["business_profit"] == "entered" and body["sources"]["ordinary_dividends"] == "app"
    assert body["result"]["filing"] == "single" and body["result"]["state_rate"] == 0.05


def test_saved_answers_are_used_when_no_form_is_sent(client, db):
    saved = {"years": {str(YEAR): {"earners": [{"label": "Job", "wages": 120000, "federal_withheld": 14000}]}}}
    assert client.put("/api/settings/plan-inputs/tax_estimate", json=saved).status_code == 200
    assert client.put("/api/settings/plan-inputs/tax_rates",
                      json={"ordinary": 22, "ltcg": 15, "state": 3}).status_code == 200
    body = _get(client, year=YEAR)
    assert body["inputs"]["wages"] == 120000
    assert body["inputs"]["state_rate"] == pytest.approx(0.03)   # the Trading Tax page's saved rate
    assert _get(client, year=YEAR - 1)["inputs"]["wages"] == 0   # each year has its own answers


def test_endpoint_what_if(client, db):
    form = json.dumps({"earners": [{"wages": 150000, "federal_withheld": 15000}], "state_rate": 0})
    body = _get(client, year=YEAR, form=form, what_if=json.dumps({"sell_long_term_gain": 10000}))
    assert body["result"]["what_if"]["change_in_total_tax"] == pytest.approx(1500)


@pytest.mark.parametrize("params", [
    {"form": "{"}, {"form": "[]"}, {"form": json.dumps({"earners": [{"wages": -1}]})},
    {"form": json.dumps({"surprise": 1})}, {"what_if": json.dumps({"extra_income": "lots"})},
    {"what_if": json.dumps({"extra_income": 1e12})},
])
def test_endpoint_refuses_bad_input(client, params):
    assert client.get("/api/tax/estimate", params={"year": YEAR, **params}).status_code == 422


def test_tax_estimate_section_bounds(client):
    url = "/api/settings/plan-inputs/tax_estimate"
    assert client.put(url, json={"years": {"26": {}}}).status_code == 422
    assert client.put(url, json={"years": {"2026": {"state_rate": 40}}}).status_code == 422
    assert client.put(url, json={"years": {"2026": {"children": 2}}}).status_code == 200


def test_default_year_is_last_year_through_april():
    assert default_year(dt.date(2027, 4, 30)) == 2026
    assert default_year(dt.date(2027, 5, 1)) == 2027
    assert default_year(dt.date(2026, 12, 29)) == 2026
