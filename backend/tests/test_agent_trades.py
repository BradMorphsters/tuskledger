"""The trading agent's account on the Trading Tax page. Fictional data."""
from __future__ import annotations

import datetime
import json

import pytest
from fastapi.testclient import TestClient

from app.config import settings
from app.database import get_db
from app.main import app
from app.models import Account, InvestmentTransaction, Security
from app.services import agent_trades
from app.services.agent_trades import AGENT_ACCOUNT_ID, AGENT_ACCOUNT_NAME, fills_to_txns

D = datetime.date


def _fill(ticker, side, qty, price, ts, **extra):
    return {"ts": ts, "status": "executed", "fill": {
        "ticker": ticker, "side": side, "qty": qty, "price": price, "notional": qty * price,
        "ts": ts, "venue": "robinhood", "state": "filled", "order_id": f"{ticker}-{ts}", **extra}}


def test_only_real_fills_count():
    ts = "2025-05-10T15:00:00Z"
    rows = [
        _fill("AAA", "buy", 1, 10.0, ts),
        _fill("AAA", "buy", 1, 10.0, ts, venue="sim"),
        _fill("AAA", "buy", 1, 10.0, ts, state="unconfirmed"),
        _fill("AAA", "buy", 0, 10.0, ts, state="cancelled"),
        {"ts": ts, "status": "skipped", "fill": None},
    ]
    (t,) = fills_to_txns(rows, {"AAA": "sec-a"})
    assert (t["plaid_security_id"], t["date"], t["account_id"]) == ("sec-a", D(2025, 5, 10), AGENT_ACCOUNT_ID)


def test_the_date_is_the_market_day_not_utc():
    (t,) = fills_to_txns([_fill("AAA", "buy", 1, 10.0, "2025-12-31T00:30:00+00:00")], {})
    assert t["date"] == D(2025, 12, 30) and t["plaid_security_id"] == "agent:AAA"


@pytest.fixture()
def page(db, tmp_path, monkeypatch):
    """10 AAA lost $400 in a linked account on May 1; the agent bought 4 on May 10."""
    a = Account(name="Brokerage", type="investment", subtype="brokerage", mask="1111", current_balance=0.0)
    db.add_all([a, Security(plaid_security_id="sec-a", ticker_symbol="AAA", name="AAA", type="equity")])
    db.flush()
    for day, kind, price in ((D(2025, 2, 3), "buy", 100.0), (D(2025, 5, 1), "sell", 60.0)):
        db.add(InvestmentTransaction(
            plaid_investment_transaction_id=f"t-{kind}", account_id=a.id, plaid_security_id="sec-a", date=day,
            name=kind, type=kind, quantity=10, price=price, amount=10 * price))
    db.commit()
    path = tmp_path / "decisions.jsonl"
    monkeypatch.setattr(settings, "AGENT_TRADING_LOG", str(path))
    monkeypatch.setattr(settings, "AGENT_TRADING_AGENT_STORE", str(tmp_path / "none.enc"))
    monkeypatch.setattr(agent_trades, "real_engine", db.get_bind())
    app.dependency_overrides[get_db] = lambda: db

    def load(*fills):
        path.write_text("".join(json.dumps(f) + "\n" for f in fills))
        r = TestClient(app).get("/api/investments/trading-tax", params={"year": 2025})
        assert r.status_code == 200, r.text
        return r.json()

    try:
        yield load
    finally:
        app.dependency_overrides.clear()


BUY = _fill("AAA", "buy", 4, 61.0, "2025-05-10T15:00:00Z")


def test_a_purchase_by_the_agent_washes_a_loss_elsewhere(page):
    t = page(BUY)
    assert t["summary"]["wash_sale_disallowed_locked"] == 160.0 and t["summary"]["net_realized"] == -240.0
    assert [(s["realized"], s["wash_disallowed"]) for s in t["by_symbol"]] == [(-240.0, 160.0)]
    assert t["matches"][0]["wash_sale_replacement_account_name"] == AGENT_ACCOUNT_NAME
    assert [(p["symbol"], p["account_name"], p["cost_basis"]) for p in t["open_positions"]] == [
        ("AAA", AGENT_ACCOUNT_NAME, 404.0)]
    assert t["agent_account"] == {"trade_count": 1, "last_trade": "2025-05-10"}


def test_the_loss_is_released_when_the_agent_sells(page):
    t = page(BUY, _fill("AAA", "sell", 4, 71.0, "2025-09-01T15:00:00Z"))
    assert t["summary"]["wash_sale_disallowed_locked"] == 0.0
    assert t["summary"]["net_realized"] == -360.0          # -400 + 4 x (71 - 61)
    assert sum(s["realized"] for s in t["by_symbol"]) == -360.0


def test_the_form_8949_export_includes_the_agent(page):
    page(BUY, _fill("AAA", "sell", 4, 71.0, "2025-09-01T15:00:00Z"))
    csv = TestClient(app).get("/api/investments/trading-tax/form-8949", params={"year": 2025}).text
    assert len(csv.strip().splitlines()) == 3


def test_an_agent_account_linked_through_plaid_is_not_counted_twice(page, monkeypatch):
    from app.agent_trading import robinhood_agent

    monkeypatch.setattr(robinhood_agent, "connection_status", lambda store: {"account": "\u2022\u2022\u2022\u20221111"})
    assert page(BUY)["agent_account"] is None


def test_the_demo_database_never_shows_the_owners_trades(page, monkeypatch):
    monkeypatch.setattr(agent_trades, "real_engine", object())
    t = page(BUY)
    assert t["agent_account"] is None and t["open_positions"] == []


def test_no_log_changes_nothing(page):
    t = page()
    assert t["summary"]["net_realized"] == -400.0 and t["agent_account"] is None
