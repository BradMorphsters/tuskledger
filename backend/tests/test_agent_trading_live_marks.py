"""The Positions table and summary cards price holdings at current prices when the caller has
them; the decision log alone only knows the price at the bot's last trade or decision."""
from app.services import agent_trading_log as log


def _buy(ticker, qty, price, ts):
    return {"ts": ts, "status": "executed",
            "decision": {"ticker": ticker, "action": "buy", "ref_price": price},
            "fill": {"ticker": ticker, "side": "buy", "qty": qty, "price": price,
                     "notional": qty * price, "venue": "robinhood"}}


ROWS = [_buy("AAA", 10, 20.0, "2026-01-05T15:00:00+00:00"),
        _buy("BBB", 4, 50.0, "2026-01-06T15:00:00+00:00")]


def test_without_live_prices_the_log_marks_are_used():
    pos = {p["ticker"]: p for p in log.positions(ROWS)}
    assert pos["AAA"]["mark"] == 20.0 and pos["AAA"]["unrealized"] == 0.0


def test_live_prices_replace_the_log_marks():
    pos = {p["ticker"]: p for p in log.positions(ROWS, {"aaa": 15.0})}
    assert pos["AAA"]["mark"] == 15.0
    assert pos["AAA"]["market_value"] == 150.0
    assert pos["AAA"]["unrealized"] == -50.0
    assert pos["BBB"]["mark"] == 50.0          # no live price for it: the log's mark stays


def test_a_zero_or_missing_live_price_is_ignored():
    pos = {p["ticker"]: p for p in log.positions(ROWS, {"AAA": 0.0, "BBB": None})}
    assert pos["AAA"]["mark"] == 20.0 and pos["BBB"]["mark"] == 50.0


def test_summary_totals_follow_the_live_prices():
    s = log.summary(ROWS, {"AAA": 15.0, "BBB": 60.0})
    assert s["market_value"] == 390.0
    assert s["unrealized"] == -10.0
    assert s["net_deployed"] == 400.0
