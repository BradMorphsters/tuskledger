"""The account read can fail without the bot mistaking it for a crash, and the fixes that came
out of the same review: state writes that don't undo a Pause, exits that close the whole
position, a wash-sale check that sees the agent's own trades.

Every figure here is made up."""
from __future__ import annotations

import datetime
from dataclasses import replace

import pytest

from app.agent_trading.bridge import plan_cycle, record_cycle, snapshot_problems
from app.agent_trading.brokers import (
    MODE_READ_ONLY,
    BrokerError,
    RobinhoodMCPBroker,
    SnapshotError,
    parse_account_state,
)
from app.agent_trading.decisions import Decision
from app.agent_trading.execution import _orders_since, place_approved_proposal
from app.agent_trading.guardrails import AccountState, GuardrailConfig, Position
from app.agent_trading.order_policy import OrderPolicy, split_sell_for_limit
from app.agent_trading.proposals import ProposalStore, generate_proposals
from app.agent_trading.state import AgentState, StateStore, reconcile
from app.agent_trading.wash_sale import db_txn_fetcher

CFG = GuardrailConfig(max_drawdown_pct=0.15)
LIMIT = OrderPolicy(order_type="limit", limit_offset_bps=25)


def _acct(cash=500.0, positions=None, prices=None, issues=()):
    positions = positions or {}
    prices = prices or {t: p.avg_price for t, p in positions.items()}
    return AccountState(cash=cash, positions=positions, prices=prices, equity_peak=0.0, issues=issues)


def _plan(snapshot, persisted, decisions=(), **kw):
    return plan_cycle(account_number="acct", snapshot=snapshot, decisions=list(decisions),
                      config=CFG, persisted=persisted, as_of="2026-01-05", **kw)


# ------------------------------------------------------------------ a failed read is not $0

def test_error_payload_raises_instead_of_reading_as_zero():
    with pytest.raises(SnapshotError):
        parse_account_state({"_error": "upstream timeout"}, [])
    with pytest.raises(SnapshotError):
        parse_account_state({}, [])
    with pytest.raises(SnapshotError):
        parse_account_state({"data": {"guide": "nothing useful"}}, [])


def test_positions_payload_without_a_list_raises():
    ok = {"data": {"cash": "100.00"}}
    with pytest.raises(SnapshotError):
        parse_account_state(ok, {"_error": "boom"})
    with pytest.raises(SnapshotError):
        parse_account_state(ok, {"data": {"unexpected": 1}})
    # an account that really has no positions is fine
    snap = parse_account_state(ok, {"data": {"positions": []}})
    assert snap.cash == 100.0 and not snap.positions and not snap.issues


def test_broker_read_raises_on_a_tool_error():
    broker = RobinhoodMCPBroker("acct", lambda tool, args: {"_error": "rate limited"},
                                mode=MODE_READ_ONLY)
    with pytest.raises(BrokerError):
        broker.snapshot()
    with pytest.raises(BrokerError):
        broker.recent_orders()


def test_held_name_without_a_price_is_flagged_not_valued_at_zero():
    portfolio = {"data": {"cash": "50"}}
    positions = [{"symbol": "AAA", "quantity": "10", "average_buy_price": "20"}]
    snap = parse_account_state(portfolio, positions, {"AAA": 0.0})
    assert snap.prices["AAA"] == 20.0          # shown at cost…
    assert snap.issues and "AAA" in snap.issues[0]   # …but not trusted
    clean = parse_account_state(portfolio, positions, {"AAA": 12.0})
    assert clean.prices["AAA"] == 12.0 and not clean.issues


def test_total_far_from_the_brokers_own_is_flagged():
    positions = [{"symbol": "AAA", "quantity": "10", "average_buy_price": "20"}]
    snap = parse_account_state({"cash": "50", "total_value": "1000"}, positions, {"AAA": 12.0})
    assert any("Robinhood reports" in i for i in snap.issues)
    near = parse_account_state({"cash": "50", "total_value": "171"}, positions, {"AAA": 12.0})
    assert not near.issues


# ------------------------------------------------------------------ and can't trip the breaker

def test_empty_read_does_not_halt_or_touch_state():
    persisted = AgentState(equity_peak=1000.0)
    plan = _plan(_acct(cash=0.0), persisted)
    assert plan.unreliable and plan.halted and not plan.sells_only
    assert plan.state == persisted and not plan.state.halted
    assert "empty" in plan.halt_reason
    assert plan.approved == []


def test_empty_read_caught_from_the_log_when_peak_was_reset():
    plan = _plan(_acct(cash=0.0), AgentState(equity_peak=0.0), expected_positions={"AAA": 5})
    assert plan.unreliable


def test_a_new_empty_account_is_not_a_problem():
    assert snapshot_problems(_acct(cash=0.0), AgentState()) == []


def test_unpriced_read_does_not_move_the_peak_or_trip():
    snap = _acct(cash=100.0, positions={"AAA": Position(10, 50.0)}, issues=("no live price for AAA",))
    persisted = AgentState(equity_peak=2000.0)
    plan = _plan(snap, persisted)
    assert plan.unreliable and plan.state == persisted
    rec = reconcile(replace(snap, cash=5000.0), persisted, expected_positions={}, executed_today=0)
    assert rec.state.equity_peak == 2000.0 and not rec.new_high


def test_positions_list_that_came_back_short_does_not_trip():
    # cash read fine, positions empty: value "fell" 40% — but every logged holding is missing
    persisted = AgentState(equity_peak=1000.0)
    plan = _plan(_acct(cash=600.0), persisted, expected_positions={"AAA": 5, "BBB": 2})
    assert plan.unreliable and not plan.state.halted and plan.state == persisted


def test_a_real_drawdown_still_trips():
    snap = _acct(cash=100.0, positions={"AAA": Position(10, 50.0)}, prices={"AAA": 30.0})
    plan = _plan(snap, AgentState(equity_peak=1000.0), expected_positions={"AAA": 10})
    assert not plan.unreliable and plan.halted and plan.sells_only and plan.state.halted


def test_unreliable_cycle_logs_nothing_and_saves_nothing(tmp_path):
    store = StateStore(tmp_path / "state.json")
    store.save(AgentState(equity_peak=1000.0))
    plan = _plan(_acct(cash=0.0), store.load(), [Decision("AAA", "buy", 10.0, target_notional=50.0)])
    rows = record_cycle(plan, log_path=tmp_path / "log.jsonl", state_store=store)
    assert rows == [] and store.load() == AgentState(equity_peak=1000.0)
    assert generate_proposals(ProposalStore(tmp_path / "p.json"), plan)[1] == []


# ------------------------------------------------------------------ state writes

def test_cycle_save_keeps_a_pause_made_while_it_ran(tmp_path):
    store = StateStore(tmp_path / "state.json")
    store.save(AgentState(equity_peak=100.0))
    base = store.load()
    plan = _plan(_acct(cash=500.0), base)            # new high → peak 500
    store.update(paused=True)                        # the person pauses mid-cycle
    store.merge_cycle(plan.prior_state, plan.state)
    after = store.load()
    assert after.paused is True and after.equity_peak == 500.0


def test_cycle_save_does_not_undo_a_rearm_made_while_it_ran(tmp_path):
    store = StateStore(tmp_path / "state.json")
    store.save(AgentState(equity_peak=1000.0, halted=True))
    base = store.load()
    snap = _acct(cash=100.0, positions={"AAA": Position(10, 50.0)}, prices={"AAA": 30.0})
    plan = _plan(snap, base)
    store.rearm(reset_peak=True)
    store.merge_cycle(plan.prior_state, plan.state)
    after = store.load()
    assert after.halted is False and after.equity_peak == 0.0


# ------------------------------------------------------------------ exits close the position

def test_limit_sell_of_a_fractional_position_is_two_orders():
    snap = _acct(positions={"AAA": Position(2.718304, 20.0)}, prices={"AAA": 12.37})
    d = Decision("AAA", "sell", 12.37, target_notional=round(2.718304 * 12.37, 2), rationale="exit")
    plan = _plan(snap, AgentState(), [d], order_policy=LIMIT)
    assert not plan.blocked
    args = [p.order_args for p in plan.approved]
    assert [(a["type"], a["quantity"]) for a in args] == [("limit", 2.0), ("market", 0.718304)]
    assert "limit_price" in args[0] and "limit_price" not in args[1]
    assert "leftover fraction" in plan.approved[1].decision.rationale


def test_limit_sell_of_under_one_share_goes_out_at_market():
    snap = _acct(positions={"AAA": Position(0.4, 20.0)}, prices={"AAA": 10.0})
    plan = _plan(snap, AgentState(), [Decision("AAA", "sell", 10.0, target_notional=4.0)],
                 order_policy=LIMIT)
    assert [(p.order_args["type"], p.order_args["quantity"]) for p in plan.approved] == [("market", 0.4)]


def test_limit_buy_under_one_share_is_still_skipped():
    plan = _plan(_acct(cash=5000.0), AgentState(),
                 [Decision("AAA", "buy", 400.0, target_notional=50.0)], order_policy=LIMIT)
    assert not plan.approved and len(plan.skipped) == 1


def test_market_full_exit_sells_exactly_what_is_held():
    # 2.718304 × 12.37 rounds UP to the cent; converted back it is more than held
    snap = _acct(positions={"AAA": Position(2.718304, 20.0)}, prices={"AAA": 12.37})
    d = Decision("AAA", "sell", 12.37, target_notional=round(2.718304 * 12.37, 2))
    plan = _plan(snap, AgentState(), [d])
    assert not plan.blocked and plan.approved[0].order_args["quantity"] == 2.718304


def test_split_leaves_whole_share_sells_and_buys_alone():
    from app.agent_trading.guardrails import ProposedOrder
    whole = ProposedOrder("AAA", "sell", 10.0, qty=3.0)
    assert [(o.qty, p) for o, p in split_sell_for_limit(whole, LIMIT)] == [(3.0, LIMIT)]
    buy = ProposedOrder("AAA", "buy", 10.0, qty=3.5)
    assert split_sell_for_limit(buy, LIMIT) == [(buy, LIMIT)]
    assert split_sell_for_limit(replace(whole, qty=3.5), None) == [(replace(whole, qty=3.5), None)]


# ------------------------------------------------------------------ approval card + timeouts

def test_gate_cautions_reach_the_approval_card(tmp_path):
    snap = _acct(cash=5000.0)
    plan = _plan(snap, AgentState(), [Decision("AAA", "buy", 10.0, target_notional=100.0)],
                 wash_sale_lookup=lambda t, s: True)
    _, queued = generate_proposals(ProposalStore(tmp_path / "p.json"), plan)
    assert queued and any("wash-sale" in n for n in queued[0].guardrail_notes)


def test_timeout_match_ignores_old_orders():
    now = "2026-01-05T15:00:00+00:00"
    orders = [
        {"symbol": "AAA", "side": "buy", "state": "filled", "created_at": "2025-06-16T19:00:00Z"},
        {"symbol": "AAA", "side": "buy", "state": "queued", "created_at": "2026-01-05T14:58:00Z"},
        {"symbol": "AAA", "side": "buy", "state": "filled"},
    ]
    assert _orders_since(orders, now) == [orders[1]]


def test_timeout_with_only_an_old_fill_parks_as_unknown(tmp_path):
    class Broker:
        account_number = "acct"

        def place_raw(self, args):
            raise TimeoutError("read timeout")

        def recent_orders(self):
            return [{"symbol": "AAA", "side": "buy", "state": "filled",
                     "created_at": "2025-06-16T19:00:00Z"}]

    store = ProposalStore(tmp_path / "p.json")
    plan = _plan(_acct(cash=5000.0), AgentState(), [Decision("AAA", "buy", 10.0, target_notional=100.0)])
    _, queued = generate_proposals(store, plan)
    p = store.decide(queued[0].id, "approve")
    res = place_approved_proposal(p, broker=Broker(), proposal_store=store)
    assert res.status == "unknown" and store.get(p.id).status == "unknown"


# ------------------------------------------------------------------ wash sale sees the agent

def test_wash_sale_fetcher_includes_the_agents_own_trades(monkeypatch):
    from app.services import agent_trades

    day = datetime.date(2026, 1, 2)
    monkeypatch.setattr(agent_trades, "agent_txns", lambda db: [
        {"date": day, "type": "sell", "quantity": 5.0, "price": 9.0, "fees": 0.0,
         "plaid_security_id": "agent:AAA", "symbol": "AAA"},
        {"date": day, "type": "buy", "quantity": 1.0, "price": 9.0, "fees": 0.0,
         "plaid_security_id": "agent:BBB", "symbol": "BBB"},
    ])

    class _Q:
        def join(self, *a, **k): return self
        def filter(self, *a, **k): return self
        def all(self): return []

    class _DB:
        def query(self, *a, **k): return _Q()

    rows = db_txn_fetcher(_DB())("aaa", datetime.date(1970, 1, 1))
    assert [r["symbol"] for r in rows] == ["AAA"]


# ------------------------------------------------------------------ the Run cycle endpoint

@pytest.fixture()
def cycle_env(tmp_path, monkeypatch, db):
    """The /proposals/generate route over temp files and a fake research list."""
    import json

    from app.config import settings
    from app.routers import agent_trading as r
    from app.services import research_store as store
    from tests.test_research import DOMAIN, REAL_SCHEMA, _doc

    research = tmp_path / "research"
    research.mkdir()
    monkeypatch.setattr(settings, "RESEARCH_DIR", str(research))
    (research / "research.schema.json").write_text(REAL_SCHEMA.read_text(encoding="utf-8"), encoding="utf-8")
    (research / f"{DOMAIN}.research.json").write_text(json.dumps(_doc()), encoding="utf-8")
    monkeypatch.setattr(store, "get_active_domain", lambda: DOMAIN)
    var = tmp_path / "var"
    monkeypatch.setattr(settings, "AGENT_TRADING_STATE", str(var / "state.json"))
    monkeypatch.setattr(settings, "AGENT_TRADING_LOG", str(var / "decisions.jsonl"))
    monkeypatch.setattr(settings, "AGENT_TRADING_EVENTS", str(var / "events.jsonl"))
    monkeypatch.setattr(settings, "AGENT_TRADING_PROPOSALS", str(var / "proposals.json"))
    monkeypatch.setattr(settings, "AGENT_TRADING_ALERTS", str(var / "alerts.jsonl"))
    monkeypatch.setattr(settings, "AGENT_TRADING_AGENT_STORE", str(var / "agent.enc"))
    monkeypatch.setattr(settings, "AGENT_TRADING_STRATEGY", "rotation")
    monkeypatch.setattr(settings, "AGENT_TRADING_MAX_DEPLOYED", 2000.0)

    def run():
        return r.agent_trading_generate_proposals(cash=2000.0, profile=None,
                                                  max_price_age_hours=48.0, db=db)

    def connect(snapshot=None, error=None):
        from app.agent_trading import robinhood_agent as ra

        class _Broker:
            account_number = "acct"

            def snapshot(self):
                if error:
                    raise error
                return snapshot

            def quotes(self, symbols):
                return {}

            def tradability(self, symbols):
                return {}

        monkeypatch.setattr(ra, "connection_status", lambda store, **k: {"connected": True})
        monkeypatch.setattr(ra, "make_broker", lambda store, **k: _Broker())
        monkeypatch.setattr(r, "_reconcile_placed", lambda *a, **k: [])

    return type("Env", (), {"r": r, "run": staticmethod(run), "connect": staticmethod(connect),
                            "store": staticmethod(r._store), "var": var})


def test_simulated_cycle_never_writes_the_live_peak(cycle_env):
    cycle_env.store().save(AgentState(equity_peak=1200.0))
    out = cycle_env.run()                      # not connected → $2,000 pretend sleeve
    assert out["source"] == "sim"
    assert cycle_env.store().load() == AgentState(equity_peak=1200.0)


def test_run_cycle_on_an_empty_read_refuses_and_does_not_halt(cycle_env):
    from fastapi import HTTPException

    from app.agent_trading.alerts import AlertLog

    cycle_env.store().save(AgentState(equity_peak=1500.0))
    pstore = cycle_env.r._proposal_store()
    seed = _plan(_acct(cash=5000.0), AgentState(), [Decision("AAA", "buy", 10.0, target_notional=100.0)])
    _, queued = generate_proposals(pstore, seed)
    cycle_env.connect(snapshot=_acct(cash=0.0))
    with pytest.raises(HTTPException) as exc:
        cycle_env.run()
    assert exc.value.status_code == 502 and "not halted" in exc.value.detail
    assert cycle_env.store().load() == AgentState(equity_peak=1500.0)
    assert pstore.get(queued[0].id).status == "pending"       # the queue was left alone
    alerts = AlertLog(cycle_env.var / "alerts.jsonl").recent(limit=5)
    assert alerts and "cycle skipped" in alerts[0]["message"]


def test_run_cycle_on_a_good_read_sets_the_peak(cycle_env):
    cycle_env.store().save(AgentState(equity_peak=0.0))
    cycle_env.connect(snapshot=_acct(cash=900.0))
    out = cycle_env.run()
    assert out["source"] == "live"
    assert cycle_env.store().load().equity_peak == 900.0


def test_status_reports_halt_from_the_state_not_the_last_log_row(cycle_env):
    import json

    cycle_env.var.mkdir(parents=True, exist_ok=True)
    (cycle_env.var / "decisions.jsonl").write_text(json.dumps(
        {"as_of": "2026-01-02", "ts": "2026-01-02T00:00:00+00:00", "halted": True,
         "decision": {"ticker": "AAA", "action": "buy"}, "status": "halted"}) + "\n")
    cycle_env.store().save(AgentState(halted=False))
    assert cycle_env.r.agent_trading_status()["halted"] is False
    assert cycle_env.r.agent_trading_summary()["halted"] is False
    cycle_env.store().save(AgentState(halted=True))
    s = cycle_env.r.agent_trading_status()
    assert s["halted"] is True and s["run_state"] == "halted"


def test_empty_research_list_refuses_instead_of_selling_everything(cycle_env, monkeypatch):
    from fastapi import HTTPException

    from app.services import research_store as store

    monkeypatch.setattr(store, "load_domain", lambda dom: {"entities": []})
    cycle_env.connect(snapshot=_acct(cash=100.0, positions={"AAA": Position(5, 10.0)}))
    with pytest.raises(HTTPException) as exc:
        cycle_env.run()
    assert exc.value.status_code == 409


def test_agent_sleeve_holdings_count_as_held_for_research_drops(cycle_env, db, monkeypatch):
    import json

    import app.database as database

    cycle_env.var.mkdir(parents=True, exist_ok=True)
    (cycle_env.var / "decisions.jsonl").write_text(json.dumps(
        {"as_of": "2026-01-02", "ts": "2026-01-02T00:00:00+00:00", "status": "executed",
         "decision": {"ticker": "AAA", "action": "buy", "ref_price": 10.0},
         "fill": {"ticker": "AAA", "side": "buy", "qty": 5.0, "price": 10.0, "notional": 50.0}}) + "\n")
    assert "AAA" not in cycle_env.r._held_tickers(db)          # demo / test database: not shown
    monkeypatch.setattr(database, "real_engine", db.get_bind())
    assert "AAA" in cycle_env.r._held_tickers(db)


def test_run_cycle_sets_stop_references_and_proposes_no_sale(cycle_env):
    snap = _acct(cash=900.0, positions={"ZZZ": Position(10, 20.0)}, prices={"ZZZ": 9.0})
    cycle_env.connect(snapshot=snap)
    out = cycle_env.run()
    assert [(s["ticker"], s["reference"], s["stop_price"]) for s in out["stops"]] == [("ZZZ", 9.0, 8.28)]
    assert not [p for p in out["proposals"] if "stop-loss" in p["rationale"]]
    assert cycle_env.r.agent_trading_stops()["stops"][0]["stop_price"] == 8.28


def test_run_cycle_on_a_refused_read_saves_no_stop_references(cycle_env):
    from fastapi import HTTPException

    cycle_env.store().save(AgentState(equity_peak=1500.0))
    cycle_env.connect(snapshot=_acct(cash=0.0))
    with pytest.raises(HTTPException):
        cycle_env.run()
    assert cycle_env.r.agent_trading_stops()["activated_at"] is None


def test_autorun_status_endpoint_and_refusal_mapping(cycle_env, monkeypatch):
    from app.agent_trading import autorun as ar
    from app.config import settings

    monkeypatch.setattr(settings, "AGENT_TRADING_AUTORUN", True)
    out = cycle_env.r.agent_trading_autorun()
    assert out["enabled"] is True and out["places_orders"] is False
    assert {c["name"] for c in out["checks"]} >= {"market_open", "connected", "not_paused", "research_current"}
    # the real wiring turns a refused cycle into a recorded skip
    monkeypatch.setattr(cycle_env.r, "_desktop_notify", lambda *a: None)
    cycle_env.store().save(AgentState(equity_peak=1500.0))
    cycle_env.connect(snapshot=_acct(cash=0.0))
    env = cycle_env.r._autorun_env()
    env.market_session = lambda: ("open", "test")
    monkeypatch.setattr("app.database.RealSessionLocal", lambda: type("S", (), {"close": lambda s: None,
                        "query": lambda s, *a, **k: None, "get_bind": lambda s: None})())
    row = ar.run_once("scheduled", env, cycle_env.r._autorun_store())
    assert row["outcome"] == "skipped" and "not trusted" in row["reason"]
    assert cycle_env.store().load() == AgentState(equity_peak=1500.0)
