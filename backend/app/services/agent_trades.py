"""The agent account's trades, in the shape the Trading Tax calculator takes.

The Robinhood account the trading agent uses isn't linked through Plaid, so its
trades never reach ``investment_transactions``. The wash-sale rule covers every
account a taxpayer owns, so the Trading Tax page reads them from the agent's own
decision log instead.

Only orders this app placed are in that log. A trade made by hand in that
account is not seen.
"""
from __future__ import annotations

import datetime
import logging
from typing import Optional
from zoneinfo import ZoneInfo

from sqlalchemy.orm import Session

from app.config import settings
from app.database import real_engine
from app.models import Account, InvestmentTransaction, Security
from app.services import agent_trading_log

log = logging.getLogger(__name__)

# Stands in for Account.id, which is always positive.
AGENT_ACCOUNT_ID = -1
AGENT_ACCOUNT_NAME = "Agent account (MCP)"

_FILLED = {"filled", "partially_filled"}
_MARKET_TZ = ZoneInfo("America/New_York")


def _trade_date(fill: dict, row: dict) -> Optional[datetime.date]:
    """The day the fill counts for, in the market's time zone."""
    try:
        ts = datetime.datetime.fromisoformat(str(fill.get("ts") or row.get("ts")).replace("Z", "+00:00"))
    except ValueError:
        return None
    if ts.tzinfo is None:
        ts = ts.replace(tzinfo=datetime.timezone.utc)
    return ts.astimezone(_MARKET_TZ).date()


def fills_to_txns(rows: list[dict], security_ids: dict[str, str]) -> list[dict]:
    """Real fills in the decision log as calculator transactions. Pure.

    ``security_ids``: ticker -> plaid_security_id, so a purchase here matches the
    same stock in the linked accounts. Simulated, queued and cancelled orders
    are left out.
    """
    out = []
    for i, row in enumerate(rows):
        f = row.get("fill") or {}
        side = str(f.get("side") or "").lower()
        ticker = str(f.get("ticker") or "").upper()
        qty, price = float(f.get("qty") or 0), float(f.get("price") or 0)
        if (f.get("venue") != "robinhood" or f.get("state") not in _FILLED
                or side not in ("buy", "sell") or not ticker or qty <= 0 or price <= 0):
            continue
        day = _trade_date(f, row)
        if day is None:
            continue
        out.append({
            "date": day,
            "type": side,
            "quantity": qty,
            "price": price,
            "fees": 0.0,
            "plaid_security_id": security_ids.get(ticker, f"agent:{ticker}"),
            "symbol": ticker,
            "plaid_investment_transaction_id": f"agent:{f.get('order_id') or i}",
            "account_id": AGENT_ACCOUNT_ID,
        })
    return out


def _linked_through_plaid(db: Session) -> bool:
    """Is the agent account also a synced account? Then its trades arrive that
    way, and adding the log's would count them twice."""
    from app.agent_trading.robinhood_agent import EncryptedJsonStore, connection_status, store_path

    try:
        account = connection_status(EncryptedJsonStore(store_path(settings.AGENT_TRADING_AGENT_STORE)))["account"]
    except Exception:  # noqa: BLE001 - an unreadable token file must not take the tax page down
        log.warning("Couldn't read the agent account number; assuming it isn't linked through Plaid.")
        return False
    if not account:
        return False
    return db.query(Account.id).filter(Account.type == "investment", Account.mask == account[-4:]).first() is not None


def agent_txns(db: Session) -> list[dict]:
    """The agent account's trades. Empty for the demo database: the log holds
    the owner's real trades."""
    if db.get_bind() is not real_engine:
        return []
    rows = agent_trading_log.load_rows(agent_trading_log.resolve_log_path(settings.AGENT_TRADING_LOG))
    if not any(r.get("fill") for r in rows) or _linked_through_plaid(db):
        return []
    # A ticker can have two securities; the one traded last is the live one.
    security_ids = {
        ticker.upper(): sid
        for ticker, sid in db.query(Security.ticker_symbol, Security.plaid_security_id)
        .join(InvestmentTransaction, InvestmentTransaction.plaid_security_id == Security.plaid_security_id)
        .filter(Security.ticker_symbol.isnot(None))
        .order_by(InvestmentTransaction.date.asc(), InvestmentTransaction.id.asc())
    }
    return fills_to_txns(rows, security_ids)
