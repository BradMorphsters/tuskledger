"""Saved answers for the Retirement, Trading Tax and Loans pages, and the phone
documents that use them. All numbers are made up."""
from __future__ import annotations

import datetime as dt
import json
import re
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from app.config import settings
from app.database import get_db
from app.main import app
from app.models import InvestmentTransaction, ManualAsset, MortgageDetail
from app.services import mobile_docs, plan_inputs

URL = "/api/settings/plan-inputs"
TODAY = dt.date.today()
RATES = {"ordinary": 32, "ltcg": 20, "state": 0}
FORM = {
    "current_age": 40, "retirement_age": 60, "spouse_age": 38, "spouse_retirement_age": "",
    "desired_annual_income": 50000, "annual_contribution": 12000, "contribution_after_first_retirement": "",
    "pension_salary_basis": 60001, "pension_pct": 50, "pension_holder": "spouse", "pension_start_age": 55,
    "ss_annual": 20000, "ss_holder": "you", "ss2_annual": 15000, "ss2_holder": "spouse",
    "roth_conversion_target_bracket": "0.12", "monte_carlo_runs": 50,
    "one_time_expenses": [{"age": 50, "amount": -10000, "label": "gift", "bucket": "roth"}],
    "step_events": [{"age": 45, "kind": "spending", "delta": 5000, "duration_years": 4, "label": "school"}],
}


@pytest.fixture()
def client(db):
    app.dependency_overrides[get_db] = lambda: db
    try:
        yield TestClient(app)
    finally:
        app.dependency_overrides.clear()


def _put(client, section, body):
    r = client.put(f"{URL}/{section}", json=body)
    assert r.status_code == 200, r.text
    return r.json()


def _web(client, path, **params):
    r = client.get(path, params=params)
    assert r.status_code == 200, r.text
    return r.json()


# ─── Store and API ───────────────────────────────────────────────────────

def test_nothing_saved(client):
    assert client.get(URL).json() == {
        "retirement": None, "tax_rates": None, "loans": None, "tax_estimate": None, "what_if": None,
        "monthly_review": None, "updated_at": None, "demo": False}


def test_sections_are_saved_separately(client):
    _put(client, "tax_rates", RATES)
    got = _put(client, "loans", {"overrides": {"liab-3": {"rate": 0.05}}, "extra": 100, "exclude": ["acct-1"]})
    assert got["tax_rates"] == RATES and got["retirement"] is None
    assert got["loans"] == {"overrides": {"liab-3": {"rate": 0.05}}, "extra": 100, "exclude": ["acct-1"]}
    assert dt.datetime.fromisoformat(got["updated_at"])
    assert {k: v for k, v in client.get(URL).json().items() if k != "demo"} == got


def test_the_form_comes_back_as_it_was_typed(client):
    got = _put(client, "retirement", FORM)["retirement"]
    assert got == {**FORM, "roth_conversion_target_bracket": 0.12}
    assert got["spouse_retirement_age"] == ""


@pytest.mark.parametrize("section, body", [
    ("tax_rates", {**RATES, "ordinary": 51}), ("tax_rates", {**RATES, "state": -1}),
    ("tax_rates", {**RATES, "note": "x"}), ("tax_rates", {"ordinary": 22}), ("tax_rates", []),
    ("retirement", {**FORM, "current_age": 12}), ("retirement", {**FORM, "current_age": ""}),
    ("retirement", {**FORM, "surprise": 1}), ("retirement", {**FORM, "return_rate": 0.5}),
    ("retirement", {**FORM, "ss_holder": "dog"}), ("retirement", {**FORM, "step_events": [{"age": 1}]}),
    ("retirement", {**FORM, "one_time_expenses": [{"age": 50, "amount": 1}] * 101}),
    ("loans", {"overrides": {"liab-3": {"rate": 0.31}}}), ("loans", {"overrides": {"../x": {"rate": 0.1}}}),
    ("loans", {"extra": -5}), ("loans", {"exclude": ["1"]}), ("other", {}),
])
def test_bad_input_is_refused_and_not_stored(client, section, body):
    assert client.put(f"{URL}/{section}", json=body).status_code == 422
    assert client.get(URL).json()["updated_at"] is None


def test_not_json_not_a_number_and_too_big(client):
    assert client.put(f"{URL}/loans", content=b"{").status_code == 422
    assert client.put(f"{URL}/loans", content=b'{"extra": NaN}').status_code == 422
    assert client.put(f"{URL}/loans", content=b" " * (plan_inputs.MAX_BYTES + 1)).status_code == 413


def test_read_only_devices_and_the_demo_cannot_save(client, monkeypatch):
    client.cookies.set("tuskledger_view", "readonly")
    assert client.put(f"{URL}/tax_rates", json=RATES).status_code == 403
    assert client.get(URL).status_code == 200
    client.cookies.clear()
    monkeypatch.setattr(settings, "DEMO_LOCKED", True)
    assert client.put(f"{URL}/tax_rates", json=RATES).status_code == 403


def test_needs_a_login(client, monkeypatch):
    monkeypatch.setattr(settings, "DEV_BYPASS_AUTH", False)
    assert client.get(URL).status_code == 401
    assert client.put(f"{URL}/tax_rates", json=RATES).status_code == 401


def test_every_field_of_the_web_form_is_accepted():
    """DEFAULTS in the web form is the contract: a new field needs a home here."""
    js = Path(__file__).resolve().parents[2] / "frontend/src/components/retirement/shared.js"
    if not js.exists():
        pytest.skip("frontend not checked out")
    block = js.read_text().split("export const DEFAULTS = {", 1)[1].split("\n}", 1)[0]
    keys = set(re.findall(r"^  (\w+):", block, re.M))
    assert len(keys) > 40
    assert keys == set(plan_inputs._retirement_model().model_fields)


@pytest.fixture()
def file_db(tmp_path, monkeypatch):
    monkeypatch.setattr(settings, "PLAN_INPUTS_DIR", str(tmp_path / "answers"))

    def open_db(name):
        return sessionmaker(bind=create_engine(f"sqlite:///{tmp_path / name}.db"))()
    return open_db


def test_each_database_has_its_own_file(file_db, tmp_path):
    real, demo = file_db("real"), file_db("demo")
    plan_inputs.save(real, "tax_rates", json.dumps(RATES).encode())
    assert [p.name for p in (tmp_path / "answers").iterdir()] == ["real.json"]
    assert plan_inputs.load(real, "tax_rates")[0] == RATES
    assert plan_inputs.load(demo, "tax_rates") == (None, None)


@pytest.mark.parametrize("content", [
    "", "{", "[]", '{"sections": 3}', '{"sections": {"tax_rates": 3}}', '{"sections": {"tax_rates": {"value": {"ordinary": 900}}}}',
    b"\xff\xfe"])
def test_a_damaged_file_reads_as_nothing_saved(file_db, tmp_path, content):
    db = file_db("real")
    (tmp_path / "answers").mkdir()
    path = tmp_path / "answers" / "real.json"
    path.write_bytes(content if isinstance(content, bytes) else content.encode())
    assert plan_inputs.load_all(db) == {"retirement": None, "tax_rates": None, "loans": None, "tax_estimate": None, "what_if": None,
        "monthly_review": None, "updated_at": None}
    plan_inputs.save(db, "tax_rates", json.dumps(RATES).encode())
    assert plan_inputs.load(db, "tax_rates")[0] == RATES


# ─── Phone documents ─────────────────────────────────────────────────────

def test_retirement_document_uses_the_saved_form(client, db, factory):
    a = factory.account(name="Work Plan", type="investment", subtype="401k", current_balance=90000.0)
    a.tax_bucket = "tax_deferred"
    db.commit()
    before = mobile_docs.build_retirement(db, TODAY)
    assert before["uses_default_inputs"] is True and before["inputs_saved_at"] is None

    saved = _put(client, "retirement", FORM)
    d = mobile_docs.build_retirement(db, TODAY)
    # What RetirementProjection.jsx sends for FORM.
    web = _web(client, "/api/analytics/retirement-projection", **{
        "current_age": 40, "retirement_age": 60, "spouse_age": 38, "desired_annual_income": 50000,
        "annual_contribution": 12000, "pension_annual": 30001, "pension_holder_age": 38, "pension_start_age": 55,
        "ss_annual": 20000, "ss_holder_age": 40, "ss2_annual": 15000, "ss2_holder_age": 38,
        "roth_conversion_target_bracket": "0.12", "monte_carlo_runs": 50,
        "one_time_expenses_json": json.dumps(FORM["one_time_expenses"]),
        "step_events_json": json.dumps(FORM["step_events"])})
    assert d["uses_default_inputs"] is False and d["inputs_saved_at"] == saved["updated_at"]
    assert d["inputs"]["current_age"] == 40 and d["inputs"]["annual_contribution"] == 12000
    for key in ("projected_balance", "effective_fi_number", "end_balance", "depleted_age", "sustainable_income"):
        assert d["summary"][key] == web[key], key
    assert d["summary"]["success_probability"] == web["monte_carlo"]["success_probability"]
    assert d["series"][1]["band"] is not None


def test_a_saved_form_the_projection_rejects_falls_back(client, db):
    _put(client, "retirement", {"current_age": 70, "retirement_age": 60})
    assert mobile_docs.build_retirement(db, TODAY)["uses_default_inputs"] is True


def test_tax_block_uses_the_saved_rates(client, db, factory):
    a = factory.account(name="Brokerage", type="investment", subtype="brokerage")
    factory.security("sec-1", "AAA")
    for i, (kind, price) in enumerate((("buy", 100.0), ("sell", 150.0))):
        db.add(InvestmentTransaction(
            plaid_investment_transaction_id=f"t{i}", account_id=a.id, plaid_security_id="sec-1", date=TODAY,
            name=kind, type=kind, quantity=10, price=price, amount=0.0))
    db.commit()
    before = mobile_docs._trading_tax(db)
    assert before["uses_default_rates"] is True and before["rates"]["ordinary"] == 0.22
    assert before["estimated_tax"] == pytest.approx(500 * 0.2625, abs=0.01)
    _put(client, "tax_rates", RATES)
    after = mobile_docs._trading_tax(db)
    assert after["uses_default_rates"] is False
    assert after["rates"] == {"ordinary": 0.32, "long_term": 0.2, "state": 0.0}
    assert after["estimated_tax"] == 160.0


@pytest.fixture()
def loans(db, factory):
    home = factory.account(name="Home", type="loan", subtype="mortgage", current_balance=100000.0)
    db.add(MortgageDetail(account_id=home.id, interest_rate_percentage=6.0, next_monthly_payment=1000.0))
    stored = ManualAsset(name="Stored", side="liability", type="auto_loan", current_value=9000.0,
                         value_as_of=TODAY, interest_rate=0.07, monthly_payment=300.0)
    bare = ManualAsset(name="Bare", side="liability", type="personal_loan", current_value=5000.0, value_as_of=TODAY)
    db.add_all([stored, bare])
    db.commit()
    return f"acct-{home.id}", f"liab-{stored.id}", f"liab-{bare.id}"


def test_loans_document_without_saved_answers(client, db, loans):
    d = mobile_docs.build_loans(db, TODAY)
    assert d["uses_saved_overrides"] is False and d["extra_per_month"] == 0 and d["excluded_from_plan"] == []
    assert next(x for x in d["loans"] if x["name"] == "Bare")["terms_missing"] is True
    assert [x["name"] for x in d["summary"]["excluded"]] == ["Bare"]
    # Saving the page's own defaults changes nothing.
    _put(client, "loans", {"overrides": {}, "extra": 0, "exclude": []})
    assert mobile_docs.build_loans(db, TODAY) == d


def test_loans_document_applies_saved_answers_like_the_page(client, db, loans):
    home, stored, bare = loans
    typed = {"rate": 0.05, "payment": 200}
    _put(client, "loans", {
        "overrides": {bare: typed, stored: {"rate": 0.01, "payment": 5000}, "liab-999": typed},
        "extra": 75, "exclude": [home]})
    d = mobile_docs.build_loans(db, TODAY)
    assert d["uses_saved_overrides"] is True and d["extra_per_month"] == 75
    assert d["excluded_from_plan"] == [home]

    by = {x["name"]: x for x in d["loans"]}
    web = _web(client, f"/api/loans/{bare}/amortization", rate_override=0.05, payment_override=200)
    assert (by["Bare"]["rate"], by["Bare"]["payment"]) == (0.05, 200)
    assert by["Bare"]["terms_missing"] is False
    assert by["Bare"]["interest_remaining"] == web["summary"]["total_interest"]
    # Terms stored with the loan win over anything typed on the page.
    assert (by["Stored"]["rate"], by["Stored"]["payment"]) == (0.07, 300.0)

    query = {"overrides": json.dumps({bare: typed}), "exclude": home}
    web = _web(client, "/api/loans/summary", extra=75, **query)
    assert d["summary"]["totals"] == {**web["totals"], "never_pays_off": False}
    assert d["plans"]["avalanche"]["total_interest"] == web["plans"]["avalanche"]["total_interest"]
    more = _web(client, "/api/loans/summary", extra=175, **query)
    assert d["extra_payments"][0]["extra_per_month"] == 100
    assert d["extra_payments"][0]["snowball"]["total_interest"] == more["plans"]["snowball"]["total_interest"]


def test_half_typed_terms_do_not_count(client, db, loans):
    _put(client, "loans", {"overrides": {loans[2]: {"rate": 0.05, "payment": 0}}})
    d = mobile_docs.build_loans(db, TODAY)
    assert next(x for x in d["loans"] if x["name"] == "Bare")["terms_missing"] is True
    assert [x["name"] for x in d["summary"]["excluded"]] == ["Bare"]
