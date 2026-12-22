"""An overpaid loan is paid off with a credit, not money owed. Fictional data."""
from __future__ import annotations

import datetime as dt

import pytest
from fastapi.testclient import TestClient

from app.database import get_db
from app.main import app
from app.models import ManualAsset, MortgageDetail


@pytest.fixture()
def client(db):
    app.dependency_overrides[get_db] = lambda: db
    try:
        yield TestClient(app)
    finally:
        app.dependency_overrides.clear()


def _loan(db, factory, balance, kind):
    """A loan with terms, as a bank account or as a hand-entered liability."""
    if kind == "account":
        a = factory.account(name="Car Loan", type="loan", subtype="auto", current_balance=balance)
        db.add(MortgageDetail(account_id=a.id, interest_rate_percentage=6.0, next_monthly_payment=300.0))
        loan_id = f"acct-{a.id}"
    else:
        m = ManualAsset(name="Car Loan", side="liability", type="auto_loan", current_value=balance,
                        value_as_of=dt.date.today(), interest_rate=0.06, monthly_payment=300.0,
                        loan_tranches=[{"label": "A", "balance": 900.0, "rate": 0.06, "payment": 300.0}]
                        if kind == "pieces" else None)
        db.add(m)
        db.flush()
        loan_id = f"liab-{m.id}"
    db.commit()
    return loan_id


@pytest.mark.parametrize("kind", ["account", "liability", "pieces"])
@pytest.mark.parametrize("balance, credit", [(-50.0, 50.0), (0.0, 0.0)])
def test_nothing_is_owed(client, db, factory, kind, balance, credit):
    loan_id = _loan(db, factory, balance, kind)
    (row,) = client.get("/api/loans/").json()["loans"]
    assert row["balance"] == 0 and row["credit_balance"] == credit
    assert row["months_remaining"] is None

    a = client.get(f"/api/loans/{loan_id}/amortization").json()
    assert a["loan"]["balance"] == 0 and a["schedule"] == [] and a["summary"]["total_interest"] == 0
    assert a["loan"].get("credit_balance", 0) == credit

    s = client.get("/api/loans/summary").json()
    assert s["totals"]["balance"] == 0 and s["totals"]["loan_count"] == 0 and s["excluded"] == []
    assert client.get("/api/analytics/debt-payoff").json()["debts"] == []


@pytest.mark.parametrize("path", ["biweekly", "refinance?new_rate=0.05&new_term_months=60",
                                  "heloc?draw_period_months_remaining=0",
                                  "pmi-dropoff?original_purchase_price=1000"])
def test_what_if_tools_accept_an_overpaid_loan(client, db, factory, path):
    loan_id = _loan(db, factory, -50.0, "account")
    assert client.get(f"/api/loans/{loan_id}/{path}").status_code == 200


def test_a_paid_off_loan_needs_no_terms(client, db):
    m = ManualAsset(name="Old Loan", side="liability", type="personal_loan", current_value=0.0,
                    value_as_of=dt.date.today())
    db.add(m)
    db.commit()
    assert client.get(f"/api/loans/liab-{m.id}/amortization").json()["schedule"] == []


@pytest.mark.parametrize("kind", ["account", "liability"])
def test_a_balance_is_still_owed(client, db, factory, kind):
    _loan(db, factory, 900.0, kind)
    (row,) = client.get("/api/loans/").json()["loans"]
    assert row["balance"] == 900.0 and row["credit_balance"] == 0 and row["months_remaining"] == 3
    assert client.get("/api/loans/summary").json()["totals"]["balance"] == 900.0
