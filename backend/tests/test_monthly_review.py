"""Month-end review: the checks, the month's summary and the endpoint.
All numbers and merchants are made up."""
from __future__ import annotations

import datetime as dt

import pytest
from fastapi.testclient import TestClient

from app.database import get_db
from app.main import app
from app.models import Account, Budget, BudgetCategory, NetWorthSnapshot, Transaction
from app.services import monthly_review as mr

TODAY = dt.date(2026, 7, 10)
YEAR, MONTH = 2026, 6


def test_month_arithmetic():
    assert mr.month_bounds(2026, 12) == (dt.date(2026, 12, 1), dt.date(2026, 12, 31))
    assert mr.month_bounds(2028, 2)[1] == dt.date(2028, 2, 29)
    assert mr.shift_month(2026, 1, -1) == (2025, 12) and mr.shift_month(2026, 12, 1) == (2027, 1)
    assert mr.default_month(dt.date(2026, 1, 3)) == (2025, 12)


@pytest.fixture()
def acct(db):
    a = Account(name="Checking", type="depository", subtype="checking", current_balance=1000)
    db.add(a)
    db.flush()
    return a


def add(db, acct, day, name, amount, category="Shopping", **kw):
    t = Transaction(account_id=acct.id, name=name, amount=amount, date=day, category=category, **kw)
    db.add(t)
    db.flush()
    return t


def review(db, **kw):
    db.commit()
    return mr.compute_monthly_review(db, YEAR, MONTH, today=TODAY, **kw)


def test_uncategorized_skips_what_the_owner_chose(db, acct):
    day = dt.date(YEAR, MONTH, 5)
    a = add(db, acct, day, "Mystery Shop", 40.0, category=None)
    b = add(db, acct, day, "Corner Store", 90.0, category="Miscellaneous")
    add(db, acct, day, "Chosen", 30.0, category="Miscellaneous", custom_category="Miscellaneous")
    add(db, acct, day, "Refund", -20.0, category=None)
    add(db, acct, day, "Moved", 500.0, category=None, is_transfer=True)
    add(db, acct, dt.date(YEAR, MONTH - 1, 5), "Last month", 10.0, category=None)
    r = review(db)
    assert [i["id"] for i in r["checks"]["uncategorized"]] == [f"uncat:{b.id}", f"uncat:{a.id}"]
    assert r["counts"]["uncategorized"] == 2


def test_duplicates_need_same_merchant_amount_account_and_days(db, acct):
    other = Account(name="Card", type="credit", subtype="credit card", current_balance=0)
    db.add(other)
    db.flush()
    first = add(db, acct, dt.date(YEAR, MONTH, 10), "Hardware Depot", 120.0)
    second = add(db, acct, dt.date(YEAR, MONTH, 12), "Hardware Depot", 120.0)
    add(db, acct, dt.date(YEAR, MONTH, 20), "Hardware Depot", 120.0)       # too far apart
    add(db, other, dt.date(YEAR, MONTH, 10), "Hardware Depot", 120.0)      # another account
    add(db, acct, dt.date(YEAR, MONTH, 10), "Hardware Depot", 121.0)       # another amount
    add(db, acct, dt.date(YEAR, MONTH, 10), "Coffee Cart", 4.0)
    add(db, acct, dt.date(YEAR, MONTH, 10), "Coffee Cart", 4.0)            # too small to flag
    dups = review(db)["checks"]["duplicates"]
    assert [d["id"] for d in dups] == [f"dup:{first.id}-{second.id}"]
    assert dups[0]["other_date"] == "2026-06-10"


def test_large_charge_is_measured_against_that_merchants_history(db, acct):
    for back in range(1, 5):
        add(db, acct, dt.date(YEAR, MONTH - back, 3), "Power Company", 100.0, category="Bills & Utilities")
    big = add(db, acct, dt.date(YEAR, MONTH, 3), "Power Company", 260.0, category="Bills & Utilities")
    add(db, acct, dt.date(YEAR, MONTH, 4), "Brand New Place", 900.0)       # no history: not "large"
    large = review(db)["checks"]["large"]
    assert [x["id"] for x in large] == [f"large:{big.id}"] and large[0]["typical_amount"] == 100.0


def test_new_merchants_come_from_the_digests_rule(db, acct):
    add(db, acct, dt.date(YEAR, MONTH - 2, 3), "Old Friend", 80.0)
    add(db, acct, dt.date(YEAR, MONTH, 3), "Old Friend", 80.0)
    add(db, acct, dt.date(YEAR, MONTH, 4), "Brand New Place", 300.0)
    add(db, acct, dt.date(YEAR, MONTH, 4), "Tiny New Place", 5.0)
    names = [x["merchant"] for x in review(db)["checks"]["new_merchants"]]
    assert names == ["Brand New Place"]


def test_over_budget_uses_the_months_budget_or_the_one_before(db, acct):
    add(db, acct, dt.date(YEAR, MONTH, 3), "Grocer", 700.0, category="Food & Dining")
    add(db, acct, dt.date(YEAR, MONTH, 4), "Grocer return", -50.0, category="Food & Dining", is_refund=True)
    add(db, acct, dt.date(YEAR, MONTH, 5), "Cinema", 40.0, category="Entertainment")
    assert review(db)["budget"] is None
    budget = Budget(month=MONTH - 1, year=YEAR)
    db.add(budget)
    db.flush()
    db.add_all([BudgetCategory(budget_id=budget.id, category="Food & Dining", limit_amount=600.0),
                BudgetCategory(budget_id=budget.id, category="Entertainment", limit_amount=100.0)])
    r = review(db)
    assert r["budget"]["carried_from"] == "2026-05" and r["budget"]["total_spent"] == 690.0
    assert r["checks"]["over_budget"] == [
        {"id": "budget:Food & Dining", "category": "Food & Dining", "limit": 600.0, "spent": 650.0, "over_by": 50.0}]


def test_summary_compares_with_last_month_and_the_average(db, acct):
    for month, pay, food in ((MONTH - 2, 5000.0, 800.0), (MONTH - 1, 5000.0, 1000.0), (MONTH, 6000.0, 1500.0)):
        add(db, acct, dt.date(YEAR, month, 1), "Payroll", -pay, category="Income")
        add(db, acct, dt.date(YEAR, month, 2), "Grocer", food, category="Food & Dining")
    db.add_all([NetWorthSnapshot(date=dt.date(YEAR, MONTH - 1, 31), net_worth=100000.0),
                NetWorthSnapshot(date=dt.date(YEAR, MONTH, 15), net_worth=101000.0),
                NetWorthSnapshot(date=dt.date(YEAR, MONTH, 30), net_worth=104500.0)])
    r = review(db)
    assert r["in_progress"] is False and r["month"] == "2026-06"
    assert r["totals"] == {"income": 6000.0, "spending": 1500.0, "net": 4500.0, "savings_rate": 0.75}
    assert r["previous"] == {"month": "2026-05", "income": 5000.0, "spending": 1000.0, "net": 4000.0}
    assert r["average"] == {"months": 2, "income": 5000.0, "spending": 900.0}
    assert r["movers"] == [{"category": "Food & Dining", "amount": 1500.0, "usual": 900.0, "change": 600.0}]
    assert r["net_worth"]["change"] == 4500.0
    assert r["biggest"][0]["merchant"] == "Grocer"


def test_ticked_items_lower_the_open_count(db, acct):
    a = add(db, acct, dt.date(YEAR, MONTH, 5), "Mystery Shop", 40.0, category=None)
    add(db, acct, dt.date(YEAR, MONTH, 6), "Other Shop", 41.0, category=None)
    saved = {"dismissed": {"2026-06": [f"uncat:{a.id}"], "2026-05": ["uncat:999"]},
             "reviewed": {"2026-06": "2026-07-02T09:00:00"}}
    r = review(db, saved=saved)
    assert r["counts"]["uncategorized"] == 2 and r["open_counts"]["uncategorized"] == 1
    assert r["open_total"] == 1 and r["reviewed_at"] == "2026-07-02T09:00:00"
    assert r["dismissed"] == [f"uncat:{a.id}"]


def test_a_month_in_progress_stops_at_today(db, acct):
    add(db, acct, dt.date(2026, 7, 5), "Grocer", 100.0, category="Food & Dining")
    add(db, acct, dt.date(2026, 7, 20), "Future", 999.0)
    db.commit()
    r = mr.compute_monthly_review(db, 2026, 7, today=TODAY)
    assert r["in_progress"] is True and r["through"] == "2026-07-10"
    assert r["totals"]["spending"] == 100.0 and r["movers"] == []


# ─── Endpoint ────────────────────────────────────────────────────────────

@pytest.fixture()
def client(db):
    app.dependency_overrides[get_db] = lambda: db
    try:
        yield TestClient(app)
    finally:
        app.dependency_overrides.clear()


def test_endpoint_defaults_to_last_month_and_reads_saved_state(client, db):
    today = dt.date.today()
    year, month = mr.default_month(today)
    key = f"{year:04d}-{month:02d}"
    body = client.get("/api/review/month").json()
    assert body["month"] == key and body["open_total"] == 0 and body["reviewed_at"] is None
    saved = {"reviewed": {key: "2026-01-01T00:00:00"}, "dismissed": {key: ["uncat:1"]}}
    assert client.put("/api/settings/plan-inputs/monthly_review", json=saved).status_code == 200
    body = client.get("/api/review/month", params={"month": key}).json()
    assert body["reviewed_at"] == "2026-01-01T00:00:00" and body["dismissed"] == ["uncat:1"]


def test_endpoint_refuses_bad_and_future_months(client):
    assert client.get("/api/review/month", params={"month": "2026-13"}).status_code == 422
    assert client.get("/api/review/month", params={"month": "June"}).status_code == 422
    future = dt.date.today().year + 1
    assert client.get("/api/review/month", params={"month": f"{future}-01"}).status_code == 422


def test_review_section_bounds(client):
    url = "/api/settings/plan-inputs/monthly_review"
    assert client.put(url, json={"reviewed": {"2026-6": "x"}}).status_code == 422
    assert client.put(url, json={"dismissed": {"2026-06": ["x" * 81]}}).status_code == 422
    assert client.put(url, json={"dismissed": {"2026-06": ["uncat:5"]}, "reviewed": {}}).status_code == 200
