"""Rotation stop-loss: measured from a kept reference price, so turning it on never proposes
a sale by itself. Every figure here is made up."""
from __future__ import annotations

from app.agent_trading.guardrails import AccountState, Position
from app.agent_trading.stops import BASIS_COST, BASIS_START, StopBook, StopStore, stop_levels, sync
from app.agent_trading.strategy import Candidate, StrategyConfig, propose, rank_universe

T0 = "2026-01-05T15:00:00+00:00"
T1 = "2026-01-06T15:00:00+00:00"
T2 = "2026-01-07T15:00:00+00:00"


def _snap(**held):
    """held: TICKER=(qty, cost, price)"""
    return AccountState(cash=100.0,
                        positions={t: Position(q, c) for t, (q, c, _p) in held.items()},
                        prices={t: p for t, (_q, _c, p) in held.items()}, equity_peak=0.0)


def _fill(ticker, side, ts):
    return {"status": "executed", "ts": ts,
            "fill": {"ticker": ticker, "side": side, "qty": 1.0, "price": 1.0, "ts": ts}}


def C(ticker, price, **kw):
    kw.setdefault("research_score", 0.9)
    kw.setdefault("rotation_score", 0.9)
    return Candidate(ticker=ticker, price=price, **kw)


CFG = StrategyConfig(profile="rotation", rotation_stop_pct=0.08)


def test_existing_holdings_start_from_todays_price_not_cost():
    book, changed = sync(StopBook(), _snap(DOWN=(10, 20.0, 9.0), UP=(5, 10.0, 14.0)), [], now=T0)
    assert changed and book.activated_at == T0
    assert book.refs["DOWN"] == {"price": 9.0, "set_at": T0, "basis": BASIS_START}
    assert book.refs["UP"]["price"] == 10.0          # in profit: the usual stop from cost


def test_turning_it_on_proposes_no_sale_for_a_name_far_under_cost():
    book, _ = sync(StopBook(), _snap(DOWN=(10, 20.0, 9.0)), [], now=T0)
    c = C("DOWN", 9.0, held_qty=10, avg_cost=20.0, stop_ref=book.price_for("DOWN"))
    assert propose([c], CFG) == []


def test_stop_fires_eight_percent_below_the_reference_and_is_unconditional():
    held = C("DOWN", 8.2, held_qty=10, avg_cost=20.0, stop_ref=9.0)      # -8.9% from 9.00
    d = propose([held], CFG)
    assert len(d) == 1 and d[0].action == "sell" and d[0].exit_kind == "thesis"
    assert "stop-loss" in d[0].rationale and "$9.00" in d[0].rationale
    assert propose([C("DOWN", 8.4, held_qty=10, avg_cost=20.0, stop_ref=9.0)], CFG) == []   # -6.7%
    row = rank_universe([held], CFG)[0]
    assert row.status == "exit" and row.action == "sell"


def test_off_by_default_and_without_a_reference():
    held = C("DOWN", 5.0, held_qty=10, avg_cost=20.0, stop_ref=9.0)
    assert propose([held], StrategyConfig(profile="rotation")) == []
    assert propose([C("DOWN", 5.0, held_qty=10, avg_cost=20.0)], CFG) == []


def test_reference_does_not_move_once_set():
    book, _ = sync(StopBook(), _snap(AAA=(10, 20.0, 9.0)), [], now=T0)
    again, changed = sync(book, _snap(AAA=(10, 20.0, 5.0)), [], now=T1)
    assert not changed and again.refs["AAA"]["price"] == 9.0
    higher, changed = sync(book, _snap(AAA=(10, 20.0, 30.0)), [], now=T1)
    assert not changed and higher.refs["AAA"]["price"] == 9.0


def test_a_new_buy_by_the_bot_is_measured_from_cost():
    book, _ = sync(StopBook(), _snap(), [], now=T0)
    book, _ = sync(book, _snap(NEW=(4, 12.0, 11.0)), [_fill("NEW", "buy", T1)], now=T2)
    assert book.refs["NEW"]["price"] == 12.0 and book.refs["NEW"]["basis"] == BASIS_COST


def test_a_position_with_no_logged_buy_never_gets_a_cost_reference():
    # e.g. the first read came back short, so activation saw nothing; the holdings turn up later
    book, _ = sync(StopBook(), _snap(), [_fill("OLD", "buy", "2025-06-01T00:00:00+00:00")], now=T0)
    book, _ = sync(book, _snap(OLD=(10, 20.0, 9.0)),
                   [_fill("OLD", "buy", "2025-06-01T00:00:00+00:00")], now=T1)
    assert book.refs["OLD"]["price"] == 9.0 and book.refs["OLD"]["basis"] == BASIS_START


def test_a_short_read_does_not_drop_references():
    book, _ = sync(StopBook(), _snap(AAA=(10, 20.0, 9.0)), [], now=T0)
    after, changed = sync(book, _snap(), [], now=T1)
    assert not changed and after.refs["AAA"]["price"] == 9.0


def test_sold_then_bought_back_gets_a_fresh_reference():
    book, _ = sync(StopBook(), _snap(AAA=(10, 20.0, 9.0)), [], now=T0)
    log = [_fill("AAA", "sell", T1)]
    gone, changed = sync(book, _snap(), log, now=T1)
    assert changed and "AAA" not in gone.refs
    log.append(_fill("AAA", "buy", T2))
    back, _ = sync(book, _snap(AAA=(3, 7.0, 6.5)), log, now="2026-01-08T15:00:00+00:00")
    assert back.refs["AAA"]["price"] == 7.0 and back.refs["AAA"]["basis"] == BASIS_COST


def test_store_round_trip_and_levels(tmp_path):
    store = StopStore(tmp_path / "stops.json")
    assert store.load() == StopBook()
    book, _ = sync(StopBook(), _snap(AAA=(10, 20.0, 10.0)), [], now=T0)
    store.save(book)
    assert store.load() == book
    assert stop_levels(book, 0.08)[0]["stop_price"] == 9.2
    (tmp_path / "stops.json").write_text("not json")
    assert store.load() == StopBook()


# --- a new buy gets its reference at the fill, not at the next cycle -------------------------

def _logged_buy(ticker, qty, price, ts):
    return {"ts": ts, "status": "executed",
            "decision": {"ticker": ticker, "action": "buy"},
            "fill": {"ticker": ticker, "side": "buy", "qty": qty, "price": price,
                     "notional": qty * price, "venue": "robinhood", "ts": ts}}


def _log_pos(rows):
    from app.services import agent_trading_log as _log
    return _log.positions(rows)


def test_new_buy_gets_a_cost_reference_from_the_fill():
    from app.agent_trading.stops import StopBook, add_for_logged_buys
    book = StopBook(activated_at="2026-03-02T15:00:00+00:00",
                    refs={"OLD": {"price": 9.0, "set_at": "2026-03-02T15:00:00+00:00", "basis": "start"}})
    rows = [_logged_buy("OLD", 5, 20.0, "2026-01-05T15:00:00+00:00"),
            _logged_buy("NEW", 40, 3.5, "2026-03-02T15:05:00+00:00")]
    out, changed = add_for_logged_buys(book, rows, _log_pos(rows), now="2026-03-02T15:06:00+00:00")
    assert changed
    assert out.refs["NEW"] == {"price": 3.5, "set_at": "2026-03-02T15:06:00+00:00", "basis": "cost"}
    assert out.refs["OLD"]["price"] == 9.0          # an existing reference is never moved


def test_an_order_still_waiting_gets_no_reference():
    from app.agent_trading.stops import StopBook, add_for_logged_buys
    book = StopBook(activated_at="2026-03-02T15:00:00+00:00")
    rows = [_logged_buy("NEW", 40, 0, "2026-03-02T15:05:00+00:00")]     # accepted, not filled yet
    out, changed = add_for_logged_buys(book, rows, _log_pos(rows), now="2026-03-02T15:06:00+00:00")
    assert not changed and "NEW" not in out.refs


def test_nothing_is_added_before_the_rule_has_started_or_for_older_buys():
    from app.agent_trading.stops import StopBook, add_for_logged_buys
    rows = [_logged_buy("AAA", 5, 20.0, "2026-01-05T15:00:00+00:00")]
    out, changed = add_for_logged_buys(StopBook(), rows, _log_pos(rows), now="2026-03-02T15:06:00+00:00")
    assert not changed and not out.refs
    started = StopBook(activated_at="2026-03-02T15:00:00+00:00")
    out, changed = add_for_logged_buys(started, rows, _log_pos(rows), now="2026-03-02T15:06:00+00:00")
    assert not changed and not out.refs             # bought before the rule: left to the cycle's baseline


def test_running_it_twice_changes_nothing_the_second_time():
    from app.agent_trading.stops import StopBook, add_for_logged_buys
    book = StopBook(activated_at="2026-03-02T15:00:00+00:00")
    rows = [_logged_buy("NEW", 40, 3.5, "2026-03-02T15:05:00+00:00")]
    once, _ = add_for_logged_buys(book, rows, _log_pos(rows), now="2026-03-02T15:06:00+00:00")
    twice, changed = add_for_logged_buys(once, rows, _log_pos(rows), now="2026-03-02T16:00:00+00:00")
    assert not changed and twice.refs == once.refs
