"""Trading Tax across New Year: a January rebuy belongs to the December loss's
year, and what is still locked carries over. Fictional data."""
from __future__ import annotations

import datetime

import pytest

from app.services.trading_tax import compute_realized_pnl
from tests.test_trading_tax_accounts import _account, _form_rows, _tax, _trade, client  # noqa: F401

D = datetime.date


@pytest.fixture()
def rebuy(db):
    """10 AAA lose $400 on Dec 20, 2024; 4 are bought back on Jan 10, 2025."""
    a = _account(db, "Brokerage", "taxable")
    _trade(db, a, "AAA", D(2024, 3, 1), "buy", 10, 100.0)
    _trade(db, a, "AAA", D(2024, 12, 20), "sell", 10, 60.0)
    _trade(db, a, "AAA", D(2025, 1, 10), "buy", 4, 61.0)
    db.commit()
    return a


def test_a_january_rebuy_washes_the_december_loss(client, rebuy):  # noqa: F811
    t = _tax(client, year=2024)
    assert t["summary"]["net_realized"] == -240.0
    assert t["summary"]["wash_sale_disallowed_locked"] == 160.0
    assert t["wash_sale_carried_in"] == {"amount": 0, "symbols": []}
    (row,) = _form_rows(client, year=2024)
    assert (row["(f) Code"], row["(g) Adjustment"], row["(h) Gain/loss"]) == ("W", "160.00", "-240.00")
    r = client.post("/api/investments/trading-tax/preflight", json={
        "plaid_security_id": "AAA", "quantity": 1, "price": 61.0, "year": 2024})
    assert r.json()["baseline"]["summary"] == t["summary"]


def test_the_new_year_starts_at_zero_and_keeps_the_locked_loss(client, rebuy):  # noqa: F811
    t = _tax(client, year=2025)
    assert t["summary"]["net_realized"] == 0 and t["summary"]["wash_sale_disallowed"] == 0
    assert t["tax"]["estimated_tax_total"] == 0 and t["by_symbol"] == []
    assert t["wash_sale_carried_in"] == {"amount": 160.0, "symbols": ["AAA"]}


def test_selling_in_the_new_year_releases_it_there(client, db, rebuy):  # noqa: F811
    _trade(db, rebuy, "AAA", D(2025, 6, 2), "sell", 4, 71.0)
    db.commit()
    new, old = _tax(client, year=2025), _tax(client, year=2024)
    assert new["summary"]["net_realized"] == -120.0        # 4 x (71 - 61) - 160
    assert new["wash_sale_carried_in"]["amount"] == 0
    assert old["summary"]["net_realized"] == -240.0        # the old year doesn't move
    assert old["summary"]["wash_sale_disallowed_captured"] == 160.0
    assert old["summary"]["wash_sale_disallowed_locked"] == 0


def test_selling_part_releases_part(client, db, rebuy):  # noqa: F811
    _trade(db, rebuy, "AAA", D(2025, 6, 2), "sell", 1, 71.0)
    db.commit()
    assert _tax(client, year=2025)["wash_sale_carried_in"]["amount"] == 120.0
    t = _tax(client, year=2024)
    assert [(s["wash_disallowed"], s["wash_locked"]) for s in t["by_symbol"]] == [(160.0, 120.0)]
    assert [m["wash_sale_locked"] for m in t["matches"]] == [120.0]


def test_a_loss_washed_by_a_retirement_purchase_never_comes_back():
    def txn(day, kind, qty, price, account):
        return {"date": day, "type": kind, "quantity": qty, "price": price, "account_id": account,
                "plaid_security_id": "AAA", "plaid_investment_transaction_id": f"{day}-{kind}"}

    s = compute_realized_pnl([
        txn(D(2025, 2, 3), "buy", 10, 100.0, 1), txn(D(2025, 5, 1), "sell", 10, 60.0, 1),
        txn(D(2025, 5, 10), "buy", 10, 61.0, 2), txn(D(2025, 9, 1), "sell", 10, 71.0, 2),
    ], tax_advantaged_account_ids=frozenset({2}))["summary"]
    assert (s["wash_sale_disallowed_locked"], s["wash_sale_disallowed_captured"]) == (400.0, 0.0)
