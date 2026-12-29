"""GET /api/mobile/docs: the phone's read-only documents.

The point of these documents is that the phone shows the same numbers as the
web, so most tests build one and compare it with what the web endpoint
returns for the same database. All names and amounts are made up.
"""
from __future__ import annotations

import datetime as dt
import json

import pytest
from fastapi import Query
from fastapi.testclient import TestClient
from sqlalchemy import event, text

from app.config import settings
from app.database import Base, get_db, get_real_db
from app.dependencies import require_auth
from app.main import app
from app.models import (
    CreditCardDetail,
    Holding,
    ManualAsset,
    MortgageDetail,
    NetWorthSnapshot,
    SavingsGoal,
)
from app.services import mobile_docs
from app.utils import utcnow

TODAY = dt.date.today()
DAY = dt.timedelta(days=1)
KEYS = {"recurring", "cashflow", "loans", "goals", "paychecks", "retirement",
        "investments", "research", "bills", "account_history"}


@pytest.fixture(autouse=True)
def research_files(tmp_path, monkeypatch):
    """Never read the research files that ship with the repo."""
    monkeypatch.setattr(settings, "RESEARCH_DIR", str(tmp_path))
    return tmp_path


@pytest.fixture()
def client(db):
    app.dependency_overrides[get_db] = lambda: db
    app.dependency_overrides[get_real_db] = lambda: db
    app.dependency_overrides[require_auth] = lambda: None
    try:
        yield TestClient(app)
    finally:
        app.dependency_overrides.clear()


@pytest.fixture()
def hdr(client):
    code = client.post("/api/mobile/pair/start").json()["code"]
    claim = client.post("/api/mobile/pair/claim", json={"code": code, "label": "pytest phone"})
    return {"X-Device-Token": claim.json()["token"]}


def _doc(client, hdr, key):
    d = client.get("/api/mobile/docs", params={"keys": key}, headers=hdr).json()["docs"][key]
    assert d["ok"], d
    return d["data"]


def _web(client, path, **params):
    r = client.get(path, params=params)
    assert r.status_code == 200, r.text
    return r.json()


@pytest.fixture()
def household(db, factory):
    """A bit of everything the builders read."""
    chk = factory.account(name="Everyday", current_balance=4000.0)
    card = factory.account(name="Blue Card", type="credit", subtype="credit card", current_balance=310.0)
    home = factory.account(name="Home Loan", type="loan", subtype="mortgage", current_balance=150000.0)
    inv = factory.account(name="Brokerage", type="investment", subtype="brokerage", current_balance=1500.0)
    closed = factory.account(name="Old Savings", subtype="savings", current_balance=0.0)
    inv.tax_bucket = "taxable"
    closed.status = "closed"

    # Pay on a fixed 14-day rhythm, last deposit five days ago.
    for i in range(20):
        factory.transaction(chk.id, amount=-1500.0, date=TODAY - (5 + 14 * i) * DAY,
                            merchant_name="Example Payroll", name="Example Payroll", category="Income")
    # The last two of eight charges at a new price: a small rise, and a drop
    # too big for the detector to treat as the same bill.
    for i in range(8):
        factory.transaction(chk.id, amount=22.0 if i < 2 else 20.0, date=TODAY - (10 + 30 * i) * DAY,
                            merchant_name="Streamly", name="Streamly", category="Entertainment")
    for i in range(12):
        factory.transaction(chk.id, amount=300.0 if i < 5 else 500.0, date=TODAY - (4 + 7 * i) * DAY,
                            merchant_name="Little Oaks", name="Little Oaks", category="Childcare")
    # Stopped four months ago.
    for i in range(4):
        factory.transaction(chk.id, amount=40.0, date=TODAY - (125 + 30 * i) * DAY,
                            merchant_name="Quiet Gym", name="Quiet Gym", category="Health")
    for i in range(40):
        factory.transaction(chk.id, amount=30.0 + i % 7, date=TODAY - (3 + 4 * i) * DAY,
                            merchant_name=f"Shop {i}", name=f"Shop {i}", category="Groceries")

    db.add(MortgageDetail(account_id=home.id, interest_rate_percentage=6.0, next_monthly_payment=1234.56,
                          next_payment_due_date=TODAY + 12 * DAY, ytd_principal_paid=1000.0))
    db.add(CreditCardDetail(account_id=card.id, last_statement_balance=300.0, minimum_payment_amount=25.0,
                            last_statement_issue_date=TODAY - 20 * DAY, next_payment_due_date=TODAY + 5 * DAY,
                            aprs=[{"apr_type": "purchase_apr", "apr_percentage": 20.0}]))
    db.add(ManualAsset(name="Study Loans", side="liability", type="student_loan", current_value=8000.0,
                       loan_tranches=[{"label": "A", "balance": 5000.0, "rate": 0.065, "payment": 60.0},
                                      {"label": "B", "balance": 3000.0, "rate": 0.035, "payment": 45.0}]))
    db.add(ManualAsset(name="Loan Without Terms", side="liability", type="personal_loan", current_value=700.0))
    db.add(SavingsGoal(name="Trip", target_amount=6000.0, target_date=TODAY + 400 * DAY,
                       source_account_ids=[chk.id]))
    db.add(SavingsGoal(name="Done", target_amount=100.0, source_account_ids=[], manual_current_amount=150.0))
    for back in range(120, -1, -1):
        db.add(NetWorthSnapshot(date=TODAY - back * DAY, total_assets=0, total_liabilities=0, net_worth=0,
                                account_balances={str(chk.id): 4000.0 - back, str(inv.id): 1500.0 - 2 * back,
                                                  str(closed.id): 5.0, "manual:1": 8000.0}))

    factory.security("sec-a", ticker_symbol="AAA")
    factory.security("sec-b", ticker_symbol="BBB")
    factory.holding(inv.id, "sec-a", quantity=10, institution_value=900.0, cost_basis=1000.0).institution_price = 90.0
    factory.holding(inv.id, "sec-b", quantity=10, institution_value=600.0, cost_basis=400.0).institution_price = 60.0
    trades = [("sec-a", 20, "buy", 100.0, 10.0), ("sec-b", 200, "buy", 40.0, 20.0), ("sec-b", 3, "sell", 30.0, 10.0)]
    for n, (sec, ago, kind, price, qty) in enumerate(trades):
        t = factory.investment_transaction(inv.id, sec, date=TODAY - ago * DAY, type=kind, quantity=qty,
                                           price=price, amount=price * qty)
        t.plaid_investment_transaction_id = f"it-{n}"
    factory.commit()
    return {"checking": chk, "card": card, "home": home, "investment": inv, "closed": closed}


@pytest.fixture(autouse=True)
def _investment_txn_ids(monkeypatch):
    """The factory leaves plaid_investment_transaction_id unset, which the
    model forbids on flush; give each row a default."""
    from itertools import count

    from app.models import InvestmentTransaction

    n = count()

    def fill(_mapper, _conn, row):
        if row.plaid_investment_transaction_id is None:
            row.plaid_investment_transaction_id = f"auto-{next(n)}"

    event.listen(InvestmentTransaction, "before_insert", fill)
    yield
    event.remove(InvestmentTransaction, "before_insert", fill)


# ─── Endpoint ────────────────────────────────────────────────────────────

def test_requires_a_device_token(client):
    assert client.get("/api/mobile/docs").status_code == 401
    assert client.get("/api/mobile/docs", headers={"X-Device-Token": "nope"}).status_code == 401


def test_empty_database_builds_every_document(client, hdr):
    body = client.get("/api/mobile/docs", headers=hdr).json()
    assert body["docs_version"] == mobile_docs.DOCS_VERSION == 1
    assert body["as_of"] == TODAY.isoformat()
    assert body["generated_at"]
    assert set(body["docs"]) == KEYS
    for key, d in body["docs"].items():
        assert d["ok"] is True, key
        assert d["version"] == 1 and isinstance(d["ms"], int)
    docs = {k: d["data"] for k, d in body["docs"].items()}
    assert docs["recurring"]["items"] == []
    assert docs["cashflow"]["forecast"]["low_point"] is None
    assert len(docs["cashflow"]["forecast"]["series"]) == 61
    assert docs["cashflow"]["calendar"]["days"] == []
    assert docs["loans"]["loans"] == docs["loans"]["extra_payments"] == []
    assert docs["loans"]["summary"]["totals"]["debt_free_date"] is None
    assert docs["goals"]["goals"] == []
    assert docs["paychecks"]["earners"] == docs["paychecks"]["upcoming"] == []
    assert docs["paychecks"]["household"]["next_payday"] is None
    assert docs["retirement"]["summary"]["current_assets"] == 0
    assert docs["investments"]["accounts"] == docs["investments"]["value_history"] == []
    assert docs["research"] == {"active": None, "domains": [], "alerts": [],
                                "counts": {"total": 0, "held": 0, "high": 0, "med": 0, "low": 0}}
    assert docs["bills"] == {"bills": {}}
    assert docs["account_history"] == {"dates": [], "accounts": []}


def test_keys_filter_and_unknown_key(client, hdr):
    r = client.get("/api/mobile/docs", params={"keys": "goals, bills,goals,nonsense,"}, headers=hdr)
    assert r.status_code == 200
    assert list(r.json()["docs"]) == ["goals", "bills", "nonsense"]
    assert r.json()["docs"]["nonsense"] == {"ok": False, "error": "unknown_key"}
    assert r.json()["docs"]["goals"]["ok"] is True


def test_one_failure_leaves_the_rest_and_leaks_nothing(client, hdr, monkeypatch, caplog):
    def boom(db, today):
        db.execute(text("select secret_detail from no_such_table"))

    monkeypatch.setitem(mobile_docs.BUILDERS, "goals", boom)
    r = client.get("/api/mobile/docs", headers=hdr)
    assert r.status_code == 200
    docs = r.json()["docs"]
    assert docs["goals"] == {"ok": False, "error": "build_failed"}
    assert all(d["ok"] for k, d in docs.items() if k != "goals")
    assert "secret_detail" not in r.text and "Traceback" not in r.text
    assert "mobile doc goals failed" in caplog.text


def test_not_a_number_becomes_null_not_a_500(client, hdr, monkeypatch):
    monkeypatch.setitem(mobile_docs.BUILDERS, "goals", lambda db, today: {"x": float("nan"), "y": [float("inf"), 1.5]})
    assert _doc(client, hdr, "goals") == {"x": None, "y": [None, 1.5]}


def test_builders_never_write(client, hdr, db, household):
    db.commit()

    def dump():
        return {t.name: [tuple(r) for r in db.execute(t.select()).all()] for t in Base.metadata.sorted_tables}

    before = dump()
    seen = []

    def record(_conn, _cur, statement, *_):
        seen.append(statement.lstrip().split(None, 1)[0].upper())

    engine = db.get_bind()
    event.listen(engine, "before_cursor_execute", record)
    try:
        docs = mobile_docs.build_docs(db, TODAY)
    finally:
        event.remove(engine, "before_cursor_execute", record)
    assert all(d["ok"] for d in docs.values())
    assert set(seen) == {"SELECT"}
    assert not db.new and not db.dirty and not db.deleted
    assert dump() == before


def test_call_endpoint_resolves_defaults_and_rejects_mistakes():
    def route(a: int = Query(...), b: int = Query(5), c: str = "plain"):
        return a, b, c

    with pytest.raises(TypeError):
        mobile_docs.call_endpoint(route, a=1)          # c is neither given nor a Query
    assert mobile_docs.call_endpoint(route, a=1, c="x") == (1, 5, "x")
    with pytest.raises(TypeError):
        mobile_docs.call_endpoint(route, c="x")        # required Query missing
    with pytest.raises(TypeError):
        mobile_docs.call_endpoint(route, a=1, c="x", d=2)


# ─── Same numbers as the web ─────────────────────────────────────────────

def test_recurring_matches_web(client, hdr, household):
    web, d = _web(client, "/api/analytics/recurring"), _doc(client, hdr, "recurring")
    assert [(i["merchant"], i["cadence"], i["amount"], i["annual_cost"], i["last_date"]) for i in d["items"]] == \
        [(r["merchant"], r["frequency"], r["avg_amount"], r["annual_cost"], r["last_date"]) for r in web["recurring"]]
    assert d["totals"]["monthly_cost"] == web["total_monthly_cost"]
    assert d["totals"]["annual_cost"] == web["total_annual_cost"]
    assert d["counts"]["total"] == web["count"]
    by = {i["merchant"]: i for i in d["items"]}
    assert by["Streamly"]["price_change"] == {
        "old_amount": 20.0, "new_amount": 22.0, "since": (TODAY - 40 * DAY).isoformat()}
    assert by["Little Oaks"]["price_change"] == {
        "old_amount": 500.0, "new_amount": 300.0, "since": (TODAY - 32 * DAY).isoformat()}
    assert by["Quiet Gym"]["price_change"] is None
    assert by["Streamly"]["status"] == "active"
    assert by["Streamly"]["next_date"] == {r["merchant"]: r for r in web["recurring"]}["Streamly"]["next_expected"]
    assert by["Quiet Gym"]["status"] == "stale" and by["Quiet Gym"]["next_date"] is None
    assert d["totals"]["stale_monthly_cost"] == by["Quiet Gym"]["monthly_cost"]
    assert d["counts"]["stale"] == 1 and d["counts"]["price_changes"] == 2


def test_cashflow_matches_web(client, hdr, household):
    d = _doc(client, hdr, "cashflow")
    web = _web(client, "/api/analytics/cash-flow-forecast", days=60, baseline="median_3")
    f = d["forecast"]
    assert [(p["date"], p["balance"]) for p in f["series"]] == [(p["date"], p["balance"]) for p in web["series"]]
    assert f["starting_cash"] == web["starting_cash"] == 4000.0
    assert f["low_point"] == web["low_point"]
    assert [(e["date"], e["label"], e["amount"]) for e in f["events"]] == \
        [(e["date"], e["source"], e["amount"]) for e in web["upcoming_events"]]
    assert {e["direction"] for e in f["events"]} == {"in", "out"}

    c = d["calendar"]
    assert c["from"] == TODAY.isoformat()
    end = dt.date.fromisoformat(c["to"])
    assert (end + DAY).day == 1 and (end.year * 12 + end.month) - (TODAY.year * 12 + TODAY.month) == 1
    cal = _web(client, "/api/analytics/cashflow-calendar", days=(end - TODAY).days)
    assert sum(len(x["events"]) for x in c["days"]) == len(cal["events"]) > 0
    assert (c["expected_in"], c["expected_out"], c["net"]) == (
        cal["summary"]["total_expected_income"], cal["summary"]["total_expected_expenses"], cal["summary"]["net"])
    assert c["days"][-1]["balance"] == pytest.approx(cal["starting_cash"] + cal["summary"]["net"], abs=0.02)


def test_loans_match_web(client, hdr, household):
    d = _doc(client, hdr, "loans")
    listed = _web(client, "/api/loans/")["loans"]
    assert [(x["id"], x["balance"], x["rate"], x["payment"]) for x in d["loans"]] == \
        [(x["id"], x["balance"], x["interest_rate"], x["monthly_payment"]) for x in listed]
    by = {x["name"]: x for x in d["loans"]}
    for loan in d["loans"]:
        if loan["terms_missing"]:
            continue
        web = _web(client, f"/api/loans/{loan['id']}/amortization")
        assert loan["months_remaining"] == web["summary"]["months"]
        assert loan["payoff_date"] == web["summary"]["payoff_date"] == loan["curve"][-1]["date"]
        assert loan["interest_remaining"] == web["summary"]["total_interest"]
        assert loan["curve"][0] == {"date": TODAY.isoformat(), "balance": loan["balance"]}
        assert loan["curve"][1]["balance"] == web["schedule"][11]["ending_balance"]
        assert loan["curve"][-1]["balance"] == 0
    assert by["Home Loan"]["ytd_principal_paid"] == 1000.0
    assert by["Home Loan"]["account_id"] == household["home"].id
    assert [p["label"] for p in by["Study Loans"]["pieces"]] == ["A", "B"]
    assert by["Study Loans"]["account_id"] is None
    assert by["Loan Without Terms"]["terms_missing"] is True and by["Loan Without Terms"]["curve"] == []

    web = _web(client, "/api/loans/summary")
    assert d["summary"]["totals"] == {**web["totals"], "never_pays_off": False}
    assert d["summary"]["payment_steps"] == web["payment_steps"]
    assert [x["name"] for x in d["summary"]["excluded"]] == ["Loan Without Terms"]
    for name in ("current", "avalanche", "snowball"):
        plan, theirs = d["plans"][name], web["plans"][name]
        assert (plan["months"], plan["debt_free_date"], plan["total_interest"]) == \
            (theirs["months"], theirs["debt_free_date"], theirs["total_interest"])
        assert plan["curve"][-1] == {"date": theirs["debt_free_date"], "balance": 0}
    with_100 = _web(client, "/api/loans/summary", extra=100)
    assert [e["extra_per_month"] for e in d["extra_payments"]] == [100, 250, 500]
    assert d["extra_payments"][0]["avalanche"]["interest_saved"] == with_100["plans"]["avalanche"]["interest_saved"] > 0
    for e in d["extra_payments"]:
        web = _web(client, "/api/loans/summary", extra=e["extra_per_month"])
        for name in ("avalanche", "snowball"):
            assert e[name]["months"] == web["plans"][name]["months"]
            assert e[name]["payoff_order"] == web["plans"][name]["payoff_order"]
        # Same extra, but finished loans' payments aren't rolled over: better
        # than the current schedule, no better than avalanche.
        assert e["avalanche"]["total_interest"] <= e["current"]["total_interest"] < d["plans"]["current"]["total_interest"]
        assert e["current"]["interest_saved"] > 0
        for plan in (e["current"], e["avalanche"], e["snowball"]):
            assert plan["curve"][0] == d["plans"]["current"]["curve"][0]
            assert plan["curve"][-1] == {"date": plan["debt_free_date"], "balance": 0}

    (card,) = d["cards_at_minimum"]
    theirs = next(x for x in _web(client, "/api/analytics/debt-payoff")["debts"] if x["kind"] == "credit_card")
    assert (card["balance"], card["minimum_payment"], card["months_remaining"], card["interest_remaining"]) == \
        (theirs["balance"], theirs["monthly_payment"], theirs["months_remaining"], theirs["total_interest_remaining"])
    assert card["rate"] == pytest.approx(0.20)


def test_an_overpaid_loan_is_paid_off(client, hdr, db, factory):
    factory.account(name="Car", type="loan", subtype="auto", current_balance=-50.0)
    db.commit()
    d = _doc(client, hdr, "loans")
    (loan,) = d["loans"]
    assert loan["balance"] == 0 and loan["credit_balance"] == 50.0
    assert loan["months_remaining"] == 0 and not loan["terms_missing"] and loan["curve"] == []
    assert d["summary"]["totals"]["balance"] == 0


def test_a_payment_below_the_interest_has_no_payoff_date(client, hdr, db):
    db.add(ManualAsset(name="Stuck", side="liability", type="personal_loan", current_value=10000.0,
                       interest_rate=0.12, monthly_payment=50.0))
    db.commit()
    d = _doc(client, hdr, "loans")
    (loan,) = d["loans"]
    assert loan["never_pays_off"] is True
    assert loan["payoff_date"] is loan["months_remaining"] is loan["interest_remaining"] is None
    assert d["summary"]["totals"]["never_pays_off"] is True
    assert d["summary"]["totals"]["debt_free_date"] is None
    assert d["plans"]["current"]["debt_free_date"] is None


def test_a_loan_that_never_ends_gets_no_dates(client, hdr, db):
    """The simulation stops after 50 years; that cut-off isn't a payoff date."""
    for name, balance, payment in (("Stuck", 10000.0, 50.0), ("Fine", 1000.0, 100.0)):
        db.add(ManualAsset(name=name, side="liability", type="personal_loan", current_value=balance,
                           interest_rate=0.12, monthly_payment=payment))
    db.commit()
    d = _doc(client, hdr, "loans")
    for steps in (d["plans"]["current"]["payoff_order"], d["summary"]["payment_steps"]):
        fine, stuck = steps
        assert (fine["name"], stuck["name"]) == ("Fine", "Stuck")
        assert fine["date"] and fine["months"] == 11
        assert stuck["date"] is stuck["months"] is None
    assert d["summary"]["next_payoff"]["name"] == "Fine"
    current, avalanche = d["plans"]["current"], d["plans"]["avalanche"]
    assert current["interest_saved"] is current["months_saved"] is None
    # Rolling over the finished loan's payment gets there, but there is
    # nothing to compare it with.
    assert avalanche["debt_free_date"] and avalanche["payoff_order"][-1]["date"]
    assert avalanche["interest_saved"] is avalanche["months_saved"] is None


def test_extra_money_that_never_finishes_a_loan_has_no_end(client, hdr, db):
    db.add(ManualAsset(name="Huge", side="liability", type="personal_loan", current_value=1000000.0,
                       interest_rate=0.12, monthly_payment=50.0))
    db.commit()
    d = _doc(client, hdr, "loans")
    assert d["summary"]["next_payoff"]["date"] is None
    for name in ("current", "avalanche", "snowball"):
        plan = d["extra_payments"][0][name]
        assert plan["debt_free_date"] is plan["interest_saved"] is plan["months_saved"] is None
        assert plan["payoff_order"][0]["date"] is None
        (phase,) = plan["extra_goes_to"]
        assert phase["from_date"] and phase["to_date"] is None


def test_blocked_harvest_says_when_it_was_last_bought(client, hdr, db, factory):
    from app.models import InvestmentTransaction
    factory.security("sec-w", "WWW")
    inv, bought = factory.account(type="investment", subtype="brokerage"), TODAY - 5 * DAY
    for i, (day, price) in enumerate(((TODAY - 200 * DAY, 100.0), (bought, 60.0))):
        db.add(InvestmentTransaction(
            plaid_investment_transaction_id=f"w{i}", account_id=inv.id, plaid_security_id="sec-w", date=day,
            name="buy", type="buy", quantity=10, price=price, amount=10 * price))
    db.add(Holding(account_id=inv.id, plaid_security_id="sec-w", quantity=20, institution_price=60.0,
                   institution_value=1200.0))
    db.commit()
    (row,) = _doc(client, hdr, "investments")["tax"]["cannot_harvest_yet"]
    assert row["last_buy_date"] == bought.isoformat()
    assert row["ok_on"] == (bought + 31 * DAY).isoformat()


def test_goals_match_web(client, hdr, household):
    web, d = _web(client, "/api/goals/"), _doc(client, hdr, "goals")
    same = ("id", "name", "current_amount", "target_amount", "progress_pct", "pace_per_month",
            "projected_date", "on_track", "target_date")
    assert [{k: g[k] for k in same} for g in d["goals"]] == [{k: g[k] for k in same} for g in web]
    trip, done = d["goals"]
    assert trip["pace_per_month"] == pytest.approx(30.0)
    assert trip["on_track"] is False and trip["remaining"] == 2000.0
    assert trip["required_per_month"] == pytest.approx(2000.0 / 13, abs=0.01)  # 400 days = 13 whole months
    assert done["reached"] is True and done["required_per_month"] is None
    assert d["counts"] == {"total": 2, "reached": 1, "on_track": 0, "behind": 1}


@pytest.mark.parametrize("target, months", [
    (dt.date(2027, 3, 15), 2), (dt.date(2027, 3, 14), 1), (dt.date(2027, 1, 31), None), (dt.date(2026, 5, 1), None)])
def test_required_per_month_counts_whole_months(target, months):
    got = mobile_docs._required_per_month(600.0, target, dt.date(2027, 1, 15))
    assert got == (None if months is None else 600.0 / months)


def test_paychecks_match_web(client, hdr, household):
    web, d = _web(client, "/api/income/schedule"), _doc(client, hdr, "paychecks")
    assert d["household"] == web["household"]
    (e,), (w,) = d["earners"], web["earners"]
    assert (e["typical_net"], e["cadence"], e["last_paid"], e["next_date"]) == \
        (w["per_check"], w["schedule"]["frequency"], w["last_paid"], w["next_paydays"][0])
    dates = [u["date"] for u in d["upcoming"]]
    assert dates[:6] == w["next_paydays"][:len(dates)]
    assert dates and max(dates) <= (TODAY + 90 * DAY).isoformat()
    assert d["recent"][0] == {"date": (TODAY - 5 * DAY).isoformat(), "earner": e["key"],
                              "name": e["name"], "amount": 1500.0}
    assert len(d["recent"]) == 12
    assert [m["period"] for m in d["months"][:4]] == ["past", "past", "past", "current"]


def test_weekly_pay_covers_the_whole_ninety_days(client, hdr, factory):
    a = factory.account()
    for i in range(20):
        factory.transaction(a.id, amount=-600.0, date=TODAY - (2 + 7 * i) * DAY,
                            merchant_name="Weekly Works", name="Weekly Works", category="Income")
    factory.commit()
    assert len(_doc(client, hdr, "paychecks")["upcoming"]) >= 12


# The query the Retirement page sends before the form is touched: DEFAULTS in
# frontend/src/components/retirement/shared.js, blanks dropped.
RETIREMENT_PAGE_QUERY = {
    "current_age": 35, "retirement_age": 65, "return_rate": 0.06, "retirement_return_rate": 0.015,
    "desired_annual_income": 80000, "interpret_target_as": "gross", "withdrawal_rate": 0.04,
    "hsa_annual_contribution": 0, "apply_irmaa": "true", "tcja_sunset_enabled": "false", "tcja_sunset_year": 2026,
    "qbi_business_income": 0, "tlh_annual": 0, "qcd_annual": 0, "pension_holder_age": 35, "pension_cola": 0,
    "ss_annual": 0, "ss_holder_age": 35, "ss_start_age": 67, "ss_cola": 0.025, "ss2_annual": 0, "ss2_holder_age": 35,
    "ss2_start_age": 67, "ss2_cola": 0.025, "ss_reduction_pct": 0, "tax_rate_ordinary": 0.22,
    "tax_rate_capital_gains": 0.15, "inflation_rate": 0.025, "healthcare_pre_medicare": 0, "slow_go_start_age": 75,
    "no_go_start_age": 85, "slow_go_multiplier": 1, "no_go_multiplier": 1, "pension_survivor_pct": 0.5,
    "survivor_spending_multiplier": 0.7, "state_tax_rate": 0, "ltc_annual_cost": 0, "ltc_start_age": 80,
    "ltc_duration_years": 3, "taxable_basis_pct": 0.5, "wage_growth_rate": 0.01, "healthcare_growth_rate": 0.015,
    "roth_conversion_amount": 0, "roth_conversion_start_age": 0, "roth_conversion_end_age": 0,
    "compute_max_sustainable": "true", "max_sustainable_target_age": 105, "monte_carlo_runs": 0,
    "return_volatility_working": 0.15, "return_volatility_retired": 0.05, "sequence_stress_preset": "none",
    "pension_annual": 0, "one_time_expenses_json": "[]", "step_events_json": "[]",
}


def test_retirement_matches_an_untouched_web_form(client, hdr, household):
    d = _doc(client, hdr, "retirement")
    web = _web(client, "/api/analytics/retirement-projection", **RETIREMENT_PAGE_QUERY)
    assert d["uses_default_inputs"] is True
    for key in ("current_assets", "projected_balance", "effective_fi_number", "on_track", "depleted_age",
                "end_balance", "monthly_contribution_to_close_gap"):
        assert d["summary"][key] == web[key], key
    assert d["summary"]["current_assets"] == 1500.0
    assert d["summary"]["max_sustainable_income"] == web["max_sustainable"]["amount"]
    assert [(p["age"], p["balance"]) for p in d["series"][1:]] == \
        [(r["age"], r["balance"]) for r in web["year_by_year"]]
    assert d["series"][0]["balance"] == 1500.0 and d["series"][0]["year"] == TODAY.year
    # The page runs no simulation by default, so there is no band to draw.
    assert d["summary"]["success_probability"] is None and all(p["band"] is None for p in d["series"])


def test_investments_match_web(client, hdr, household):
    d = _doc(client, hdr, "investments")
    s, t = _web(client, "/api/investments/summary"), _web(client, "/api/investments/trading-tax")
    assert (d["totals"]["value"], d["totals"]["gain"], d["totals"]["gain_pct"]) == \
        (s["total_value"], s["total_gain_loss"], s["total_gain_loss_pct"])
    assert [(a["account_id"], a["gain"]) for a in d["accounts"]] == \
        [(a["account_id"], a["gain_loss"]) for a in s["accounts"]]
    everything = {"value": 1500.0, "cost_basis": 1400.0, "gain": 100.0, "gain_pct": 7.14, "holdings_share": 1.0}
    assert d["totals"]["measured"] == d["accounts"][0]["measured"] == everything
    tax = d["tax"]
    assert tax["rates"] == {"ordinary": 0.22, "long_term": 0.15, "state": 0.0425}
    assert tax["realized"] == {k: t["summary"][k] for k in tax["realized"]}
    assert tax["estimated_tax"] == t["tax"]["estimated_tax_total"]
    if (TODAY - 3 * DAY).year == TODAY.year:
        assert tax["realized"]["net_realized"] == -100.0
    assert [(w["ticker"], w["until"]) for w in tax["do_not_rebuy"]] == \
        [(w["symbol"], w["safe_to_rebuy_on"]) for w in t["wash_watch"]["do_not_rebuy"]]
    assert "BBB" in [w["ticker"] for w in tax["do_not_rebuy"]]
    assert [(w["ticker"], w["ok_on"]) for w in tax["cannot_harvest_yet"]] == \
        [("AAA", (TODAY + 11 * DAY).isoformat())]
    assert [c["estimated_tax_savings"] for c in tax["harvest_candidates"]] == \
        [c["estimated_tax_savings"] for c in t["tlh_candidates"]]
    assert [c["tax_saved_by_waiting"] for c in tax["becoming_long_term"]] == \
        [c["savings_from_holding"] for c in t["lt_savings"]] != []


def test_tax_block_leaves_out_retirement_accounts(client, hdr, db, factory, household):
    factory.account(name="Roth", type="investment", subtype="roth", current_balance=500.0)
    db.commit()
    tax = _doc(client, hdr, "investments")["tax"]
    assert tax["excludes_tax_advantaged"] is True and tax["excluded_account_count"] == 1


def test_measured_gain_leaves_out_what_has_no_cost_basis(client, hdr, factory, household):
    """A balance without a cost basis is no gain, in the web's total or in `measured`."""
    factory.account(name="Plan", type="investment", subtype="401k", current_balance=5000.0)
    factory.security("sec-c", ticker_symbol="CCC")
    factory.holding(household["investment"].id, "sec-c", quantity=1, institution_value=500.0)
    factory.commit()
    d = _doc(client, hdr, "investments")
    assert d["totals"]["gain"] == 100.0
    web = client.get("/api/investments/summary").json()
    assert (web["total_gain_loss"], web["gain_measured_value"], web["gain_unmeasured_value"]) == (100.0, 1500.0, 5500.0)
    assert d["totals"]["measured"]["gain"] == 100.0 and d["totals"]["measured"]["holdings_share"] == 0.75
    assert {a["name"]: a["measured"] and a["measured"]["gain"] for a in d["accounts"]} == {
        "Plan": None, "Brokerage": 100.0}


def test_portfolio_history_skips_days_missing_an_account(db, household):
    history = mobile_docs._portfolio_history(db, TODAY)
    assert history[-1] == {"date": TODAY, "value": 1500.0}
    assert all((b["date"] - a["date"]).days >= 1 for a, b in zip(history, history[1:]))
    assert 91 <= len(history) < 121  # daily for 90 days, weekly before that
    snap = db.query(NetWorthSnapshot).filter_by(date=TODAY).one()
    snap.account_balances = {k: v for k, v in snap.account_balances.items() if k != str(household["investment"].id)}
    db.commit()
    assert mobile_docs._portfolio_history(db, TODAY)[-1]["date"] == TODAY - DAY


def test_research_matches_web(client, hdr, household, research_files):
    (research_files / "sample.research.json").write_text(json.dumps({
        "meta": {"domain": "sample", "title": "Sample", "last_updated": "2026-01-01T00:00:00Z"},
        "entities": [
            {"id": "AAA", "ticker": "AAA", "name": "Alpha", "category": "Widgets", "scores": {"conviction": 90},
             "review": {"next_due": "2020-01-01"}},
            *({"id": f"W{i}", "ticker": f"W{i}", "name": f"Watch {i}", "scores": {},
               "review": {"next_due": "2020-01-01"}} for i in range(40)),
        ],
    }))
    d, web = _doc(client, hdr, "research"), _web(client, "/api/research/sample/alerts")
    assert d["active"] == "sample" and d["domains"][0]["count"] == 41
    assert d["counts"]["total"] == len(web) > 40
    assert len(d["alerts"]) == 30
    assert [(a["ticker"], a["severity"], a["type"]) for a in d["alerts"]] == \
        [(a["ticker"], a["severity"], a["type"]) for a in web[:30]]
    big = next(a for a in d["alerts"] if a["type"] == "large_below_cost")
    assert "unrealized -$100" in big["message"] and big["held"] is True


def test_account_history(client, hdr, household):
    d = _doc(client, hdr, "account_history")
    assert len(d["dates"]) == 90 and d["dates"][-1] == TODAY.isoformat()
    by = {a["account_id"]: a["balances"] for a in d["accounts"]}
    assert set(by) == {household["checking"].id, household["investment"].id}  # closed and unseen ones left out
    assert by[household["checking"].id][-2:] == [3999.0, 4000.0]
    assert all(len(b) == 90 for b in by.values())


# ─── Bills: say "paid" only when the data shows it ───────────────────────

def _bill(db, account, kind="credit_card"):
    return mobile_docs.build_bills(db, TODAY)["bills"][f"{account.id}:{kind}"]


@pytest.fixture()
def card(db, factory):
    a = factory.account(name="Blue Card", type="credit", subtype="credit card")
    d = CreditCardDetail(account_id=a.id, last_statement_balance=300.0, minimum_payment_amount=25.0,
                         last_statement_issue_date=TODAY - 28 * DAY, next_payment_due_date=TODAY - 3 * DAY)
    db.add(d)
    db.commit()
    return a, d


def test_bill_ids_match_what_sync_sends(client, hdr, household):
    sent = client.get("/api/mobile/sync", headers=hdr).json()["upcoming_bills"]
    d = _doc(client, hdr, "bills")["bills"]
    assert {b["id"]: b["due_date"] for b in sent} == {k: v["due_date"] for k, v in d.items()}
    assert len(sent) == 2


def test_card_without_a_payment_is_not_seen_rather_than_unpaid(db, card):
    assert _bill(db, card[0])["status"] == "not_seen"


@pytest.mark.parametrize("amounts, status", [
    ([300.0], "paid"), ([100.0, 200.0], "paid"), ([350.0], "paid"), ([25.0], "minimum_met"), ([10.0], "partial")])
def test_card_payments_since_the_statement(db, factory, card, amounts, status):
    for i, amt in enumerate(amounts):
        factory.transaction(card[0].id, amount=-amt, date=TODAY - (10 + i) * DAY, is_transfer=True)
    factory.commit()
    b = _bill(db, card[0])
    assert (b["status"], b["basis"], b["paid_amount"]) == (status, "transactions", sum(amounts))
    assert b["paid_on"] == TODAY - 10 * DAY


def test_card_ignores_what_is_not_a_payment_on_this_statement(db, factory, card):
    a = card[0]
    factory.transaction(a.id, amount=-300.0, date=TODAY - 28 * DAY, is_transfer=True)  # closing day
    factory.transaction(a.id, amount=-300.0, date=TODAY - 5 * DAY)                     # a store return
    factory.transaction(a.id, amount=-300.0, date=TODAY - 1 * DAY, is_transfer=True).pending = True
    factory.commit()
    assert _bill(db, a)["status"] == "not_seen"


def test_card_payment_the_bank_reports(db, card):
    card[1].last_payment_date, card[1].last_payment_amount = TODAY - 6 * DAY, 300.0
    db.commit()
    assert (_bill(db, card[0])["status"], _bill(db, card[0])["basis"]) == ("paid", "bank_reported")
    card[1].last_payment_date = TODAY - 40 * DAY  # that one was for the statement before
    db.commit()
    assert _bill(db, card[0])["status"] == "not_seen"


def test_card_that_cannot_be_judged_is_unknown(db, factory, card):
    a, d = card
    factory.transaction(a.id, amount=-300.0, date=TODAY - 10 * DAY, is_transfer=True)
    factory.transaction(a.id, amount=300.0, date=TODAY - 7 * DAY, is_transfer=True)  # bounced
    factory.commit()
    assert _bill(db, a)["status"] == "unknown"
    d.last_statement_issue_date = None
    db.commit()
    assert _bill(db, a)["status"] == "unknown"
    d.last_statement_issue_date = TODAY - 90 * DAY  # a statement from another cycle
    db.commit()
    assert _bill(db, a)["status"] == "unknown"


def test_a_refund_flagged_as_a_transfer_is_not_a_payment(db, factory, card):
    """The transfer detector pairs equal amounts across accounts, so a store
    refund can end up flagged like a payment."""
    a = card[0]
    factory.transaction(a.id, amount=80.0, date=TODAY - 40 * DAY, merchant_name="Corner Shop")
    factory.transaction(a.id, amount=-80.0, date=TODAY - 9 * DAY, merchant_name="corner shop", is_transfer=True)
    factory.transaction(a.id, amount=-40.0, date=TODAY - 8 * DAY, merchant_name=None,
                        name="CASH BACK REWARD", is_transfer=True)
    factory.commit()
    assert _bill(db, a)["status"] == "not_seen"
    # The card's own bank can sell things too (a yearly fee); a payment is still one.
    factory.transaction(a.id, amount=95.0, date=TODAY - 50 * DAY, merchant_name="Example Bank")
    factory.transaction(a.id, amount=-300.0, date=TODAY - 7 * DAY, merchant_name="Example Bank",
                        name="ONLINE PAYMENT, THANK YOU", is_transfer=True)
    factory.commit()
    assert _bill(db, a)["status"] == "paid"


def test_a_returned_payment_counts_even_when_not_flagged(db, factory, card):
    factory.transaction(card[0].id, amount=-300.0, date=TODAY - 10 * DAY, is_transfer=True)
    factory.transaction(card[0].id, amount=300.0, date=TODAY - 7 * DAY, name="RETURNED PAYMENT", merchant_name=None)
    factory.commit()
    assert _bill(db, card[0])["status"] == "unknown"


def test_a_payment_the_day_after_closing_proves_nothing(db, factory, card):
    """Banks date by their own clock: it may be the last statement's payment."""
    a, d = card
    factory.transaction(a.id, amount=-300.0, date=d.last_statement_issue_date + DAY, is_transfer=True)
    factory.commit()
    assert _bill(db, a)["status"] == "unknown"
    factory.transaction(a.id, amount=-300.0, date=TODAY - 10 * DAY, is_transfer=True)
    factory.commit()
    assert (_bill(db, a)["status"], _bill(db, a)["paid_amount"]) == ("paid", 300.0)


def test_a_card_the_bank_calls_overdue_is_never_settled(db, factory, card):
    a, d = card
    d.is_overdue = True
    factory.transaction(a.id, amount=-300.0, date=TODAY - 10 * DAY, is_transfer=True)
    factory.commit()
    assert _bill(db, a)["status"] == "unknown"


def test_a_payment_to_another_card_settles_nothing_here(db, factory, card):
    other = factory.account(name="Red Card", type="credit", subtype="credit card")
    factory.transaction(other.id, amount=-300.0, date=TODAY - 10 * DAY, is_transfer=True)
    factory.commit()
    assert _bill(db, card[0])["status"] == "not_seen"


def test_card_with_nothing_owed_is_settled(db, card):
    card[1].last_statement_balance = 0.0
    db.commit()
    assert (_bill(db, card[0])["status"], _bill(db, card[0])["basis"]) == ("paid", "nothing_owed")


@pytest.fixture()
def mortgage(db, factory):
    bank = factory.account(name="Everyday")
    a = factory.account(name="Home Loan", type="loan", subtype="mortgage")
    d = MortgageDetail(account_id=a.id, next_monthly_payment=1234.56, next_payment_due_date=TODAY - 2 * DAY)
    db.add(d)
    db.commit()
    return a, d, bank


def test_mortgage_status(db, factory, mortgage):
    a, d, bank = mortgage
    assert _bill(db, a, "mortgage")["status"] == "not_seen"
    factory.transaction(bank.id, amount=1234.56, date=TODAY - 20 * DAY)  # could be last month's, late
    factory.transaction(bank.id, amount=1234.00, date=TODAY - 2 * DAY)   # close is not the same
    factory.commit()
    assert _bill(db, a, "mortgage")["status"] == "not_seen"
    factory.transaction(bank.id, amount=1234.56, date=TODAY - 3 * DAY)
    factory.commit()
    assert _bill(db, a, "mortgage") == {"due_date": TODAY - 2 * DAY, "status": "paid", "basis": "transactions",
                                        "paid_amount": 1234.56, "paid_on": TODAY - 3 * DAY}
    d.past_due_amount = 50.0
    db.commit()
    assert _bill(db, a, "mortgage")["status"] == "unknown"


def test_mortgage_amount_moved_between_own_accounts_is_not_a_payment(db, factory, mortgage):
    a, _, bank = mortgage
    savings = factory.account(name="Rainy Day", subtype="savings")
    factory.transaction(bank.id, amount=1234.56, date=TODAY - 3 * DAY, is_transfer=True)
    factory.transaction(savings.id, amount=-1234.56, date=TODAY - 2 * DAY, is_transfer=True)
    factory.commit()
    assert _bill(db, a, "mortgage")["status"] == "not_seen"


def test_mortgage_reported_by_the_lender(db, mortgage):
    a, d, _ = mortgage
    d.last_payment_date, d.last_payment_amount = TODAY - 2 * DAY, 1234.56
    db.commit()
    assert (_bill(db, a, "mortgage")["status"], _bill(db, a, "mortgage")["basis"]) == ("paid", "bank_reported")
    d.last_payment_amount = 600.0
    db.commit()
    assert _bill(db, a, "mortgage")["status"] == "unknown"


def test_round_mortgage_amount_is_not_matched_by_amount_alone(db, factory, mortgage):
    a, d, bank = mortgage
    d.next_monthly_payment = 1500.0
    factory.transaction(bank.id, amount=1500.0, date=TODAY - 2 * DAY)
    factory.commit()
    assert _bill(db, a, "mortgage")["status"] == "not_seen"
