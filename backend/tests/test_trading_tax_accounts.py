"""Which accounts count on the Trading Tax page: sales inside a 401(k), IRA or
HSA aren't taxed. Fictional data; 2025 throughout, so no test depends on today."""
from __future__ import annotations

import csv
import datetime
import io

import pytest
from fastapi.testclient import TestClient

from app.database import get_db
from app.main import app
from app.models import Account, Holding, InvestmentTransaction, Security
from app.services import assistant_retrieval as retrieval
from app.services.trading_tax import TAX_ADVANTAGED_SUBTYPES, is_tax_advantaged, retirement_bucket

D = datetime.date


@pytest.fixture()
def client(db):
    app.dependency_overrides[get_db] = lambda: db
    try:
        yield TestClient(app)
    finally:
        app.dependency_overrides.clear()


def _account(db, name, bucket, subtype="brokerage"):
    a = Account(name=name, type="investment", subtype=subtype, tax_bucket=bucket, current_balance=1000.0)
    db.add(a)
    db.flush()
    return a


def _trade(db, account, ticker, day, kind, qty, price):
    if not db.query(Security).filter_by(plaid_security_id=ticker).first():
        db.add(Security(plaid_security_id=ticker, ticker_symbol=ticker, name=ticker, type="equity"))
    db.add(InvestmentTransaction(
        plaid_investment_transaction_id=f"{account.id}-{ticker}-{day}-{kind}", account_id=account.id,
        plaid_security_id=ticker, date=day, name=f"{kind} {ticker}", type=kind, quantity=qty, price=price,
        amount=qty * price if kind == "buy" else -qty * price))
    db.flush()


def _tax(client, **params):
    r = client.get("/api/investments/trading-tax", params={"year": 2025, **params})
    assert r.status_code == 200, r.text
    return r.json()


def _form_rows(client, **params):
    r = client.get("/api/investments/trading-tax/form-8949", params={"year": 2025, **params})
    return list(csv.DictReader(io.StringIO(r.text)))


@pytest.fixture()
def accounts(db):
    """$400 lost in a brokerage account, $1,100 gained in a Roth IRA."""
    taxable, roth = _account(db, "Brokerage", "taxable"), _account(db, "Roth IRA", "roth", "roth")
    _trade(db, taxable, "AAA", D(2025, 2, 3), "buy", 10, 100.0)
    _trade(db, taxable, "AAA", D(2025, 5, 1), "sell", 10, 60.0)
    _trade(db, roth, "BBB", D(2025, 2, 3), "buy", 10, 100.0)
    _trade(db, roth, "BBB", D(2025, 5, 1), "sell", 10, 210.0)
    _trade(db, roth, "CCC", D(2025, 2, 3), "buy", 1, 100.0)
    _trade(db, roth, "DDD", D(2025, 6, 2), "sell", 1, 50.0)       # no buy on record
    db.commit()
    return taxable, roth


def test_retirement_gains_are_not_taxed(client, accounts):
    t = _tax(client)
    assert t["summary"]["net_realized"] == -400.0
    assert t["tax"]["estimated_tax_total"] == -105.0
    assert t["excludes_tax_advantaged"] is True and t["excluded_account_count"] == 1
    assert t["tax_advantaged"] is False
    assert {m["symbol"] for m in t["matches"]} == {"AAA"}
    assert {s["symbol"] for s in t["by_symbol"]} == {"AAA"}
    assert t["open_positions"] == [] and t["unmatched_sells"] == []


def test_selecting_a_retirement_account_shows_its_sales_untaxed(client, accounts):
    _, roth = accounts
    t = _tax(client, account_id=roth.id)
    assert t["tax_advantaged"] is True
    assert t["summary"]["net_realized"] == 1150.0
    assert t["tax"]["estimated_tax_total"] == 0.0 and t["tax"]["carryover_to_next_year"] == 0.0
    assert t["quarterly_pacing"]["projected_full_year_tax"] == 0.0
    assert t["lt_savings"] == [] and t["tlh_candidates"] == []
    assert [p["symbol"] for p in t["open_positions"]] == ["CCC"]
    assert [u["symbol"] for u in t["unmatched_sells"]] == ["DDD"]
    assert t["excludes_tax_advantaged"] is False and t["excluded_account_count"] == 0


def test_selecting_a_taxable_account_is_taxed(client, accounts):
    taxable, _ = accounts
    t = _tax(client, account_id=taxable.id)
    assert t["tax_advantaged"] is False and t["tax"]["estimated_tax_total"] == -105.0


def test_form_8949_lists_taxable_sales_only(client, accounts):
    taxable, roth = accounts
    (row,) = _form_rows(client)
    assert "AAA" in row["(a) Description"] and row["(h) Gain/loss"] == "-400.00"
    assert len(_form_rows(client, account_id=taxable.id)) == 1
    assert _form_rows(client, account_id=roth.id) == []


def test_a_purchase_in_an_ira_still_washes_a_taxable_loss(client, db):
    taxable, ira = _account(db, "Brokerage", "taxable"), _account(db, "IRA", "tax_deferred", "ira")
    _trade(db, taxable, "AAA", D(2025, 2, 3), "buy", 10, 100.0)
    _trade(db, taxable, "AAA", D(2025, 5, 1), "sell", 10, 60.0)
    _trade(db, ira, "AAA", D(2025, 5, 10), "buy", 10, 61.0)
    db.commit()
    t = _tax(client)
    assert t["summary"]["wash_sale_disallowed"] == 400.0 and t["summary"]["net_realized"] == 0.0
    assert t["tax"]["estimated_tax_total"] == 0.0
    assert t["cross_account_wash_count"] == 1
    assert _form_rows(client)[0]["(f) Code"] == "W"


def test_a_loss_inside_an_ira_never_reaches_a_taxable_basis(client, db):
    taxable, ira = _account(db, "Brokerage", "taxable"), _account(db, "IRA", "tax_deferred", "ira")
    _trade(db, ira, "AAA", D(2025, 2, 3), "buy", 10, 100.0)
    _trade(db, ira, "AAA", D(2025, 5, 1), "sell", 10, 60.0)
    _trade(db, taxable, "AAA", D(2025, 5, 10), "buy", 10, 61.0)
    _trade(db, taxable, "AAA", D(2025, 9, 1), "sell", 10, 71.0)
    db.commit()
    t = _tax(client)
    assert t["summary"]["net_realized"] == 100.0 and t["cross_account_wash_count"] == 0


def test_excluded_from_retirement_is_still_taxed_and_harvestable(client, db):
    a = _account(db, "Borrowed Money", "excluded")
    _account(db, "Main", "taxable")
    _trade(db, a, "AAA", D(2025, 2, 3), "buy", 10, 100.0)
    _trade(db, a, "AAA", D(2025, 5, 1), "sell", 5, 120.0)
    db.add(Holding(account_id=a.id, plaid_security_id="AAA", quantity=5, institution_price=80.0,
                   institution_value=400.0))
    db.commit()
    t = _tax(client)
    assert t["summary"]["net_realized"] == 100.0 and t["excluded_account_count"] == 0
    assert [c["symbol"] for c in t["tlh_candidates"]] == ["AAA"]


@pytest.mark.parametrize("bucket, subtype, untaxed", [
    ("taxable", "ira", False), ("excluded", "401k", False),     # the owner's choice wins
    ("roth", "brokerage", True), ("tax_deferred", None, True), ("hsa", "hsa", True),
    (None, "ira", True), (None, "Roth 401k", True), (None, "403B", True), ("", "hsa", True),
    (None, "brokerage", False), (None, None, False), (None, "trust", False), (None, "other", False),
])
def test_is_tax_advantaged(bucket, subtype, untaxed):
    assert is_tax_advantaged(bucket, subtype) is untaxed


@pytest.mark.parametrize("bucket, subtype, expected", [
    (None, "ira", "tax_deferred"), (None, "401K", "tax_deferred"), ("", "sep ira", "tax_deferred"),
    (None, "roth", "roth"), (None, "Roth 401k", "roth"), (None, "hsa", "hsa"),
    ("taxable", "ira", "taxable"), ("excluded", "401k", "excluded"), ("roth", "401k", "roth"),  # the owner's choice wins
    (None, "retirement", "taxable"), (None, "pension", "taxable"), (None, "529", "taxable"),
    (None, "brokerage", "taxable"), (None, None, "taxable"),
])
def test_retirement_bucket(bucket, subtype, expected):
    assert retirement_bucket(bucket, subtype) == expected


def test_the_two_subtype_rules_agree():
    from app.services.trading_tax import _BUCKET_BY_SUBTYPE

    assert set(_BUCKET_BY_SUBTYPE) <= TAX_ADVANTAGED_SUBTYPES


# ─── "What if I sell": today's date, because that is what it simulates ───

TODAY = D.today()
LONG_AGO = TODAY - datetime.timedelta(days=800)
NEW_YEAR = D(TODAY.year, 1, 1)


@pytest.fixture()
def holdings(db):
    """AAA is held in a brokerage account and, for longer, in an IRA."""
    taxable, ira = _account(db, "Brokerage", "taxable"), _account(db, "New IRA", None, "ira")
    for a, ticker, day, kind, price in (
        (taxable, "OLD", LONG_AGO, "buy", 100.0),
        (taxable, "OLD", D(TODAY.year - 1, 6, 1), "sell", 900.0),       # last year's gain
        (taxable, "BBB", LONG_AGO, "buy", 100.0),
        (taxable, "BBB", NEW_YEAR, "sell", 150.0),
        (ira, "CCC", LONG_AGO, "buy", 100.0),
        (ira, "CCC", NEW_YEAR, "sell", 700.0),
        (ira, "AAA", LONG_AGO - datetime.timedelta(days=90), "buy", 10.0),
        (taxable, "AAA", LONG_AGO, "buy", 100.0),
        (ira, "EEE", LONG_AGO, "buy", 10.0),
    ):
        _trade(db, a, ticker, day, kind, 10, price)
    db.commit()
    return taxable, ira


def _preflight(client, ticker, **body):
    return client.post("/api/investments/trading-tax/preflight",
                       json={"plaid_security_id": ticker, "quantity": 10, "price": 120.0, **body})


def test_preflight_starts_from_the_pages_own_figures(client, holdings):
    taxable, _ = holdings
    page = client.get("/api/investments/trading-tax").json()
    assert page["summary"]["net_realized"] == 500.0
    for body in ({}, {"sell_account_id": taxable.id}, {"account_id": taxable.id}):
        out = _preflight(client, "AAA", **body).json()
        assert out["baseline"]["summary"] == page["summary"]
        assert out["baseline"]["tax"] == page["tax"]
        assert out["delta"]["lt_added"] == 200.0        # the brokerage lot, not the IRA's older one


@pytest.mark.parametrize("ticker, named", [("AAA", True), ("EEE", True), ("EEE", False)])
def test_preflight_refuses_shares_in_a_retirement_account(client, holdings, ticker, named):
    _, ira = holdings
    r = _preflight(client, ticker, **({"sell_account_id": ira.id} if named else {}))
    assert r.status_code == 400 and "isn't taxed" in r.json()["detail"]


def test_preflight_sees_a_replacement_bought_in_an_ira(client, db, holdings):
    taxable, ira = holdings
    _trade(db, ira, "AAA", TODAY - datetime.timedelta(days=5), "buy", 10, 60.0)
    db.commit()
    for key in ("sell_account_id", "account_id"):
        out = _preflight(client, "AAA", price=50.0, **{key: taxable.id}).json()
        assert out["wash_sale_triggered"] is True and out["delta"]["wash_sale_added"] == 500.0


def test_an_untagged_ira_is_recognised_by_its_subtype(client, db):
    ira, plain = _account(db, "New IRA", None, "ira"), _account(db, "New Brokerage", None)
    for a, ticker in ((ira, "AAA"), (plain, "BBB")):
        _trade(db, a, ticker, D(2025, 2, 3), "buy", 1, 100.0)
        _trade(db, a, ticker, D(2025, 5, 1), "sell", 1, 150.0)
    db.commit()
    t = _tax(client)
    assert [m["symbol"] for m in t["matches"]] == ["BBB"]
    assert t["wash_watch"]["retirement_accounts"] == ["New IRA"]


@pytest.mark.parametrize("question, figures", [
    ("what are my realized gains this year", ["a $400 loss"]),
    ("short vs long term gains", ["a $400 loss short-term", "$0 long-term"]),
    ("how much capital loss carries forward", ["$400", "nothing carries forward"]),
    ("do I have any wash sales", ["No wash-sale"]),
])
def test_ask_tusk_answers_with_the_pages_figures(db, accounts, question, figures):
    out = retrieval.answer(db, question, today=D(2025, 7, 1))
    assert out["intent"] == "trading_tax" and out["found"], out
    for f in figures:
        assert f in out["answer"], out["answer"]


def test_ask_tusk_without_sales_says_so(db):
    out = retrieval.answer(db, "what are my realized gains this year", today=D(2025, 7, 1))
    assert "don't see any realized" in out["answer"]
