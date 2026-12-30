"""Automatic runs: readiness checks first, a cycle only when they pass, and never a placement.
Every figure here is made up."""
from __future__ import annotations

import datetime

from app.agent_trading import autorun as ar
from app.agent_trading.guardrails import AccountState, Position
from app.agent_trading.lifecycle import market_session
from app.agent_trading.state import AgentState
from app.agent_trading.stops import StopBook

NOW = "2026-01-05T15:00:00+00:00"
EPOCH = 1_767_625_200.0


def _ent(t, conviction=80, due="2026-02-01"):
    return {"ticker": t, "scores": {"conviction": conviction, "upside": 70}, "review": {"next_due": due}}


class World:
    def __init__(self, tmp_path):
        self.session = ("open", "regular trading hours")
        self.connected = True
        self.state = AgentState()
        self.entities = [_ent("AAA"), _ent("BBB")]
        self.prices = {"AAA": {"fetched_at": EPOCH - 3600}}
        self.cycle_result = {"proposals": [], "stops": []}
        self.cycle_error = None
        self.cycles = 0
        self.snapshot = AccountState(cash=100.0, positions={"AAA": Position(10, 20.0)},
                                     prices={"AAA": 10.0}, equity_peak=0.0)
        self.stops = StopBook(activated_at=NOW, refs={"AAA": {"price": 10.0, "set_at": NOW, "basis": "start"}})
        self.notes = []
        self.phoned = 0
        self.store = ar.AutorunStore(tmp_path / "autorun.json")

    def _cycle(self):
        self.cycles += 1
        if self.cycle_error:
            raise self.cycle_error
        return self.cycle_result

    @property
    def env(self):
        return ar.Env(
            now_iso=lambda: NOW, now_epoch=lambda: EPOCH, market_session=lambda: self.session,
            connected=lambda: self.connected, load_state=lambda: self.state,
            load_entities=lambda: self.entities, load_prices=lambda: self.prices,
            run_cycle=self._cycle, read_snapshot=lambda: self.snapshot,
            load_stops=lambda: self.stops, stop_pct=0.08,
            notify=lambda title, body: self.notes.append((title, body)),
            order_waiting=self._phone)

    def _phone(self):
        self.phoned += 1


def test_ready_run_with_nothing_to_do(tmp_path):
    w = World(tmp_path)
    row = ar.run_once("scheduled", w.env, w.store)
    assert row["outcome"] == "nothing" and w.cycles == 1 and w.notes == [] and w.phoned == 0
    assert w.store.load().runs[-1]["trigger"] == "scheduled"


def test_orders_waiting_send_one_alert(tmp_path):
    w = World(tmp_path)
    w.cycle_result = {"proposals": [{"side": "sell", "ticker": "AAA"}], "stops": []}
    row = ar.run_once("scheduled", w.env, w.store)
    assert row["outcome"] == "queued" and row["queued"] == 1
    assert len(w.notes) == 1 and "sell AAA" in w.notes[0][1] and "approve" in w.notes[0][0]
    assert w.phoned == 1


def test_blocking_checks_skip_without_running_a_cycle(tmp_path):
    for change, word in (
        (lambda w: setattr(w, "session", ("closed", "weekend")), "closed"),
        (lambda w: setattr(w, "connected", False), "not connected"),
        (lambda w: setattr(w, "state", AgentState(paused=True)), "paused"),
    ):
        w = World(tmp_path)
        change(w)
        row = ar.run_once("scheduled", w.env, w.store)
        assert row["outcome"] == "skipped" and word in row["reason"] and w.cycles == 0
        assert w.notes == []          # your own pause, or a weekend, is not worth an alert


def test_a_refused_account_read_is_a_skip_with_an_alert(tmp_path):
    w = World(tmp_path)
    w.cycle_error = ar.CycleRefused("No cycle was run: account read not trusted")
    row = ar.run_once("scheduled", w.env, w.store)
    assert row["outcome"] == "skipped" and "not trusted" in row["reason"]
    assert len(w.notes) == 1 and "skipped" in w.notes[0][0]


def test_a_crash_is_recorded_not_raised(tmp_path):
    w = World(tmp_path)
    w.cycle_error = RuntimeError("boom")
    assert ar.run_once("scheduled", w.env, w.store)["outcome"] == "error"


def test_overdue_research_is_reported_but_does_not_block(tmp_path):
    w = World(tmp_path)
    w.entities = [_ent("AAA", due="2025-12-01"), _ent("BBB")]
    w.cycle_result = {"proposals": [], "stops": [{"ticker": "AAA"}]}
    row = ar.run_once("scheduled", w.env, w.store)
    assert row["outcome"] == "nothing" and w.cycles == 1
    research = next(c for c in row["checks"] if c["name"] == "research_current")
    assert not research["ok"] and not research["blocking"] and "AAA that you hold" in research["detail"]


def test_stale_prices_are_reported(tmp_path):
    w = World(tmp_path)
    w.prices = {"AAA": {"fetched_at": EPOCH - 72 * 3600}}
    checks = {c.name: c for c in ar.advisory_checks(w.env)}
    assert not checks["prices_fresh"].ok and not checks["prices_fresh"].blocking


def test_watch_is_quiet_when_nothing_changed(tmp_path):
    w = World(tmp_path)
    assert ar.watch(w.env, w.store) is None and w.cycles == 0     # first look only remembers
    assert ar.watch(w.env, w.store) is None and w.cycles == 0


def test_watch_runs_when_a_rating_changes_but_not_on_a_price_rewrite(tmp_path):
    w = World(tmp_path)
    ar.watch(w.env, w.store)
    w.entities[0]["fundamentals"] = {"price": 12.3}               # the file is rewritten often
    assert ar.watch(w.env, w.store) is None
    w.entities[0]["scores"]["conviction"] = 60
    row = ar.watch(w.env, w.store)
    assert row["trigger"] == "research_changed" and w.cycles == 1
    assert ar.watch(w.env, w.store) is None                       # once per change


def test_watch_runs_once_when_a_stop_is_hit(tmp_path):
    w = World(tmp_path)
    ar.watch(w.env, w.store)
    w.snapshot = AccountState(cash=100.0, positions={"AAA": Position(10, 20.0)},
                              prices={"AAA": 9.1}, equity_peak=0.0)   # -9% from 10.00
    row = ar.watch(w.env, w.store)
    assert row["trigger"] == "stop_hit" and "AAA" in row["detail"] and w.cycles == 1
    assert ar.watch(w.env, w.store) is None and w.cycles == 1     # not again today


def test_watch_ignores_a_read_with_issues_and_a_paused_loop(tmp_path):
    w = World(tmp_path)
    ar.watch(w.env, w.store)
    w.snapshot = AccountState(cash=0.0, positions={"AAA": Position(10, 20.0)}, prices={"AAA": 1.0},
                              equity_peak=0.0, issues=("no live price for AAA",))
    assert ar.watch(w.env, w.store) is None
    w.snapshot = AccountState(cash=0.0, positions={"AAA": Position(10, 20.0)}, prices={"AAA": 1.0},
                              equity_peak=0.0)
    w.state = AgentState(paused=True)
    assert ar.watch(w.env, w.store) is None and w.cycles == 0


def test_2027_market_holidays_and_weekends():
    et = datetime.timezone(datetime.timedelta(hours=-5))
    assert market_session(datetime.datetime(2027, 1, 1, 11, 0, tzinfo=et))[0] == "closed"
    assert market_session(datetime.datetime(2027, 1, 18, 11, 0, tzinfo=et))[0] == "closed"
    assert market_session(datetime.datetime(2027, 1, 4, 11, 0, tzinfo=et))[0] == "open"
    assert market_session(datetime.datetime(2027, 1, 2, 11, 0, tzinfo=et))[0] == "closed"


def test_jobs_do_nothing_while_the_setting_is_off(monkeypatch):
    from app.config import settings
    from app.routers import agent_trading as r

    monkeypatch.setattr(settings, "AGENT_TRADING_AUTORUN", False)
    monkeypatch.setattr(r, "_autorun_env", lambda: (_ for _ in ()).throw(AssertionError("must not run")))
    assert r.autorun_job() is None and r.autorun_watch_job() is None
