"""Approving the bot's orders from the phone (routers/mobile_trading.py).

Simulated broker only: no network, no money. What must hold: only a phone the owner allowed can
approve, only the order it showed, only once, and only while the order could be placed.
"""
from __future__ import annotations

import datetime
import inspect
import threading
import time
from types import SimpleNamespace
from urllib.parse import parse_qs, urlsplit

import pytest
from fastapi.testclient import TestClient

from app.agent_trading.brokers import BrokerError, SimulatedBroker
from app.agent_trading.execution import place_approved_proposal
from app.agent_trading.proposals import Proposal, ProposalStore
from app.agent_trading.state import AgentState, StateStore
from app.database import get_db, get_real_db
from app.dependencies import require_auth, require_real_auth
from app.main import app
from app.routers import agent_trading as web
from app.routers import mobile_trading
from app.routers.mobile import require_device_token
from app.services import phone_approvals as approvals

BASE = "/api/mobile/trading"


class Broker(SimulatedBroker):
    """Counts what reaches it; can be slow, refuse, or time out."""

    def __init__(self, *, delay=0.0, error=None):
        super().__init__(starting_cash=10_000.0)
        self.sent, self.delay, self.error = [], delay, error

    def place_order(self, order):
        self.sent.append(order)
        time.sleep(self.delay)
        if self.error:
            raise self.error
        return super().place_order(order)


@pytest.fixture()
def bot(tmp_path, monkeypatch):
    """The bot's files in a temp folder, with a simulated broker standing in for Robinhood."""
    monkeypatch.setattr(web.settings, "AGENT_TRADING_STATE", str(tmp_path / "state.json"))
    monkeypatch.setattr(web.settings, "AGENT_TRADING_LOG", str(tmp_path / "log.jsonl"))
    monkeypatch.setattr(web.settings, "AGENT_TRADING_EVENTS", str(tmp_path / "events.jsonl"))
    monkeypatch.setattr(web.settings, "AGENT_TRADING_PROPOSALS", str(tmp_path / "proposals.json"))
    monkeypatch.setattr(web.settings, "AGENT_TRADING_ALERTS", str(tmp_path / "alerts.jsonl"))
    monkeypatch.setattr(web.settings, "AGENT_TRADING_AGENT_STORE", str(tmp_path / "rh.enc"))
    monkeypatch.setattr(approvals, "_challenges", {})

    class Bot:
        broker = Broker()
        proposals = ProposalStore(tmp_path / "proposals.json")
        state = StateStore(tmp_path / "state.json")
        folder = tmp_path

        def queue(self, oid="abc123def456", ticker="ZZZQ", side="buy", minutes_ago=0, **args):
            made = datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(minutes=minutes_ago)
            args = args or {"quantity": 10.0, "type": "limit", "limit_price": 2.5}
            self.proposals.add([Proposal(
                id=oid, cycle_id="c1", as_of=made.date().isoformat(), ticker=ticker, side=side,
                order_args={"account_number": "SECRET-ACCT", "symbol": ticker, "side": side, **args},
                est_price=2.5, est_notional=25.0, qty=args.get("quantity"), rationale="made-up reason",
                created_at=made.isoformat(), expires_at=(made + datetime.timedelta(days=1)).isoformat())])
            return oid

        def status(self, oid="abc123def456"):
            return self.proposals.get(oid).status

    b = Bot()
    monkeypatch.setattr(web, "_live_broker", lambda: b.broker)
    monkeypatch.setattr(web, "_read_broker", lambda: None)
    return b


@pytest.fixture()
def client(db):
    app.dependency_overrides[get_db] = lambda: db
    app.dependency_overrides[get_real_db] = lambda: db
    app.dependency_overrides[require_auth] = lambda: None
    app.dependency_overrides[require_real_auth] = lambda: 0
    try:
        yield TestClient(app, base_url="http://localhost:8000")
    finally:
        app.dependency_overrides.clear()


class Phone:
    """What the app does, from pairing on."""

    def __init__(self, client, label="phone"):
        code = client.post("/api/mobile/pair/start").json()["code"]
        token = client.post("/api/mobile/pair/claim", json={"code": code, "label": label}).json()["token"]
        self.client, self.headers, self.key = client, {"X-Device-Token": token}, None
        self.id = self.challenge()["device_id"]

    def get(self, path=""):
        return self.client.get(BASE + path, headers=self.headers)

    def post(self, path, body=None):
        return self.client.post(BASE + path, json=body, headers=self.headers)

    def challenge(self):
        return self.post("/challenge").json()

    def scan(self):
        qr = self.client.post(f"/api/agent-trading/phones/{self.id}/allow")
        assert qr.status_code == 200, qr.text
        # The picture is checked elsewhere; the key in it is what is waiting on the laptop.
        return approvals._store().read()["pending"][str(self.id)]["key"]

    def turn_on(self, key=None):
        key = key or self.scan()
        c = self.challenge()["challenge"]
        r = self.post("/turn-on", {"challenge": c, "signature": approvals.sign(key, approvals.setup_message(self.id, c))})
        if r.status_code == 200:
            self.key = key
        return r

    def signed(self, action, oid, terms, key=None):
        c = self.challenge()["challenge"]
        msg = approvals.decision_message(action, oid, terms, c)
        return {"action": action, "challenge": c, "signature": approvals.sign(key or self.key or "none", msg)}

    def decide(self, action="approve", oid="abc123def456"):
        shown = self.get(f"/orders/{oid}").json()
        return self.post(f"/orders/{oid}/decide", self.signed(action, oid, shown["terms"]))


@pytest.fixture()
def phone(client, bot):
    p = Phone(client)
    assert p.turn_on().status_code == 200
    return p


def code(r):
    return r.json()["detail"]["code"]


# ---------------------------------------------------------------- the ordinary path

def test_approve_places_what_the_phone_showed(phone, bot):
    bot.queue()
    seen = phone.get().json()
    assert seen["can_approve"] and [o["terms"] for o in seen["waiting"]] == ["Buy 10 shares of ZZZQ, at most $2.50 each"]
    r = phone.decide()
    assert r.status_code == 200, r.text
    assert r.json()["outcome"] == "filled"
    assert [(o.ticker, o.side, o.qty) for o in bot.broker.sent] == [("ZZZQ", "buy", 10.0)]
    assert bot.proposals.get("abc123def456").status == "placed"
    after = phone.get().json()
    assert after["waiting"] == [] and after["recent"][0]["state"] == "filled"


def test_who_approved_is_recorded(phone, bot, monkeypatch):
    bot.queue()
    seen = []
    real = ProposalStore.decide
    monkeypatch.setattr(ProposalStore, "decide", lambda self, pid, action, **k: seen.append(k["by"]) or real(self, pid, action, **k))
    phone.decide()
    assert seen == [f"phone:{phone.id}"]


def test_reject_places_nothing(phone, bot):
    bot.queue()
    assert phone.decide("reject").json()["outcome"] == "rejected"
    assert bot.status() == "rejected" and bot.broker.sent == []
    assert code(phone.decide("approve")) == "already_decided"


def test_the_account_number_never_leaves(phone, bot):
    bot.queue()
    assert "SECRET-ACCT" not in phone.get().text + phone.get("/orders/abc123def456").text + phone.decide().text


# ---------------------------------------------------------------- who may approve

def test_no_token_no_access(client, bot):
    for method, path in [("get", ""), ("get", "/positions"), ("post", "/challenge"), ("post", "/turn-on"),
                         ("get", "/orders/x"), ("post", "/orders/x/decide")]:
        assert getattr(client, method)(BASE + path).status_code == 401


def test_the_device_token_alone_cannot_decide(client, bot):
    bot.queue()
    p = Phone(client)
    assert p.get().json()["can_approve"] is False
    for action in ("approve", "reject"):
        r = p.decide(action)
        assert r.status_code == 403 and code(r) == "not_allowed"
    assert bot.status() == "pending" and bot.broker.sent == []


def test_a_wrong_key_is_refused(phone, bot):
    bot.queue()
    terms = phone.get("/orders/abc123def456").json()["terms"]
    r = phone.post("/orders/abc123def456/decide", phone.signed("approve", "abc123def456", terms, key="guess"))
    assert code(r) == "bad_signature" and bot.broker.sent == []


def test_another_phones_key_or_challenge_is_refused(client, phone, bot):
    bot.queue()
    other = Phone(client, "other")
    other.turn_on()
    terms = phone.get("/orders/abc123def456").json()["terms"]
    signed = phone.signed("approve", "abc123def456", terms)
    assert other.post("/orders/abc123def456/decide", signed).status_code == 403
    c = other.challenge()["challenge"]
    msg = approvals.decision_message("approve", "abc123def456", terms, c)
    r = phone.post("/orders/abc123def456/decide",
                   {"action": "approve", "challenge": c, "signature": approvals.sign(phone.key, msg)})
    assert code(r) == "too_slow" and bot.broker.sent == []


@pytest.mark.parametrize("change", ["action", "order", "terms"])
def test_a_signature_covers_the_action_the_order_and_its_terms(phone, bot, change):
    bot.queue()
    bot.queue("ffff00001111", ticker="YYYQ")
    terms = phone.get("/orders/abc123def456").json()["terms"]
    if change == "action":
        body = {**phone.signed("reject", "abc123def456", terms), "action": "approve"}
    elif change == "order":
        body = phone.signed("approve", "ffff00001111", terms)
    else:
        body = phone.signed("approve", "abc123def456", terms.replace("10", "1"))
    assert code(phone.post("/orders/abc123def456/decide", body)) == "bad_signature"
    assert bot.broker.sent == []


def test_a_request_cannot_be_replayed(phone, bot):
    bot.broker = Broker(error=BrokerError("no thanks"))      # leaves the order open to a second try
    bot.queue()
    terms = phone.get("/orders/abc123def456").json()["terms"]
    body = phone.signed("approve", "abc123def456", terms)
    assert phone.post("/orders/abc123def456/decide", body).json()["outcome"] == "try_again"
    assert code(phone.post("/orders/abc123def456/decide", body)) == "too_slow"
    assert len(bot.broker.sent) == 1


def test_a_challenge_runs_out(phone, bot, monkeypatch):
    bot.queue()
    terms = phone.get("/orders/abc123def456").json()["terms"]
    monkeypatch.setattr(approvals, "CHALLENGE_TTL_S", -1)
    assert code(phone.post("/orders/abc123def456/decide", phone.signed("approve", "abc123def456", terms))) == "too_slow"


def test_turning_it_off_and_revoking(client, phone, bot):
    bot.queue()
    client.post(f"/api/agent-trading/phones/{phone.id}/stop")
    assert code(phone.decide()) == "not_allowed"
    phone.turn_on()
    client.post(f"/api/mobile/devices/{phone.id}/revoke")
    assert phone.get().status_code == 401
    assert client.get("/api/agent-trading/phones").json()["phones"] == []
    assert client.post(f"/api/agent-trading/phones/{phone.id}/allow").status_code == 404


def test_the_setup_code_runs_out_and_works_once(client, bot, monkeypatch):
    p = Phone(client)
    monkeypatch.setattr(approvals, "SETUP_TTL_S", -1)
    assert p.turn_on().status_code == 403
    monkeypatch.setattr(approvals, "SETUP_TTL_S", 300)
    key = p.scan()
    assert p.turn_on("wrong").status_code == 403
    assert p.turn_on(key).status_code == 200
    assert p.turn_on(key).status_code == 403


def test_a_new_code_leaves_the_old_key_working_until_it_is_scanned(phone, bot):
    bot.queue()
    phone.scan()
    assert phone.decide().json()["outcome"] == "filled"


def test_the_key_is_encrypted_on_disk(phone, bot):
    raw = (bot.folder / "phone_approvals.json.enc").read_text()
    assert raw.startswith("enc:v1:") and phone.key not in raw


def test_the_qr_code_holds_the_key(client, bot, monkeypatch):
    seen = []
    monkeypatch.setattr(approvals, "qr_png_data_url", lambda s: seen.append(s) or "data:x")
    p = Phone(client)
    key = p.scan()
    q = parse_qs(urlsplit(seen[0]).query)
    assert seen[0].startswith("tuskledger://approvals?") and q == {"phone": [str(p.id)], "key": [key]}


def test_allowing_a_phone_needs_the_laptop(client, bot):
    p = Phone(client)
    app.dependency_overrides.pop(require_real_auth)
    remote = TestClient(app, base_url="http://localhost:8000", client=("192.168.1.50", 5000))
    for method, path in [("get", ""), ("post", f"/{p.id}/allow"), ("post", f"/{p.id}/stop")]:
        assert getattr(remote, method)("/api/agent-trading/phones" + path, headers=p.headers).status_code == 401


def test_off_in_demo_mode(phone, bot, monkeypatch):
    bot.queue()
    monkeypatch.setattr(mobile_trading, "_is_demo_request", lambda r: True)
    assert code(phone.get()) == "demo"
    assert code(phone.post("/orders/abc123def456/decide", phone_body())) == "demo"


def phone_body():
    return {"action": "approve", "challenge": "c", "signature": "0" * 64}


# ---------------------------------------------------------------- when an order can't be placed

def test_an_old_order_is_refused_and_not_used_up(phone, bot):
    bot.queue(minutes_ago=121)
    seen = phone.get().json()
    assert seen["waiting"] == [] and seen["recent"][0]["state"] == "expired"
    assert code(phone.decide()) == "expired"
    assert bot.status() == "pending" and bot.broker.sent == []


def test_the_phone_and_the_bot_agree_on_too_old(bot):
    limit = inspect.signature(place_approved_proposal).parameters["max_age_minutes"].default
    assert mobile_trading.APPROVE_WITHIN_MIN == limit


def test_seconds_left_counts_down_to_the_same_moment(phone, bot):
    bot.queue(minutes_ago=90)
    assert 1790 <= phone.get().json()["waiting"][0]["seconds_left"] <= 1800


@pytest.mark.parametrize("state,side,want", [
    (AgentState(paused=True), "buy", "paused"), (AgentState(paused=True), "sell", "paused"),
    (AgentState(halted=True), "buy", "halted")])
def test_paused_or_halted_leaves_it_waiting(phone, bot, state, side, want):
    bot.queue(side=side)
    bot.state.save(state)
    assert code(phone.decide()) == want
    assert bot.status() == "pending" and bot.broker.sent == []


def test_not_connected_leaves_it_waiting(phone, bot):
    bot.queue()
    bot.broker = None
    assert code(phone.decide()) == "not_connected"
    assert bot.status() == "pending"


def test_an_order_that_is_gone(phone, bot):
    assert code(phone.get("/orders/nope")) == "gone"


def test_a_clean_refusal_by_the_broker_can_be_tried_again(phone, bot):
    bot.queue()
    bot.broker = Broker(error=BrokerError("not enough buying power"))
    r = phone.decide().json()
    assert r["outcome"] == "try_again" and "buying power" in r["reason"]
    assert phone.get().json()["waiting"][0]["state"] == "try_again"
    bot.broker = Broker()
    assert phone.decide().json()["outcome"] == "filled"
    assert len(bot.broker.sent) == 1


def test_a_timeout_is_unknown_and_cannot_be_tried_again(phone, bot):
    bot.queue()
    bot.broker = Broker(error=TimeoutError("timed out"))
    assert phone.decide().json()["outcome"] == "unknown"
    bot.broker = Broker()
    assert code(phone.decide()) == "already_decided"
    assert bot.broker.sent == [] and phone.get().json()["waiting"] == []


def test_a_crash_after_sending_is_unknown(phone, bot, monkeypatch):
    bot.queue()
    monkeypatch.setattr(ProposalStore, "mark_placed", lambda *a, **k: (_ for _ in ()).throw(OSError("disk full")))
    assert phone.decide().json()["outcome"] == "unknown"
    assert len(bot.broker.sent) == 1


# ---------------------------------------------------------------- double taps

@pytest.fixture()
def at_once(phone):
    """The tests' database session can't be shared by threads; the token check isn't the point here."""
    phone.challenge()
    app.dependency_overrides[require_device_token] = lambda: SimpleNamespace(id=phone.id)
    return phone


def test_two_taps_at_once_place_one_order(at_once, bot):
    phone = at_once
    bot.broker = Broker(delay=0.3)
    bot.queue()
    terms = phone.get("/orders/abc123def456").json()["terms"]
    bodies = [phone.signed("approve", "abc123def456", terms) for _ in range(5)]
    results = []
    ts = [threading.Thread(target=lambda b=b: results.append(phone.post("/orders/abc123def456/decide", b)))
          for b in bodies]
    [t.start() for t in ts]
    [t.join() for t in ts]
    assert len(bot.broker.sent) == 1
    assert sorted(r.status_code for r in results) == [200, 409, 409, 409, 409]


def test_phone_and_web_at_once_place_one_order(at_once, bot):
    phone = at_once
    bot.broker = Broker(delay=0.3)
    bot.queue()
    terms = phone.get("/orders/abc123def456").json()["terms"]
    body = phone.signed("approve", "abc123def456", terms)
    a = threading.Thread(target=lambda: phone.post("/orders/abc123def456/decide", body))
    b = threading.Thread(target=lambda: phone.client.post("/api/agent-trading/proposals/abc123def456/approve"))
    a.start(), b.start(), a.join(), b.join()
    assert bot.status() == "placed"
    assert len(bot.broker.sent) == 1


# ---------------------------------------------------------------- words

@pytest.mark.parametrize("side,args,want", [
    ("buy", {"quantity": 40.0, "limit_price": 1.25}, "Buy 40 shares of ZZZQ, at most $1.25 each"),
    ("sell", {"quantity": 1.0, "limit_price": 1234.5}, "Sell 1 share of ZZZQ, at least $1,234.50 each"),
    ("sell", {"quantity": 0.412345}, "Sell 0.412345 shares of ZZZQ at the market price"),
    ("buy", {"amount": 150.0}, "Buy $150.00 of ZZZQ at the market price"),
    ("buy", {"quantity": 2000, "limit_price": 0.0451}, "Buy 2,000 shares of ZZZQ, at most $0.0451 each")])
def test_terms(side, args, want):
    p = Proposal(id="1", cycle_id="c", as_of="", ticker="ZZZQ", side=side, order_args=args)
    assert approvals.order_terms(p) == want


def test_positions_carry_their_stop_price(phone, bot, monkeypatch):
    monkeypatch.setattr(web, "agent_trading_positions", lambda: {"prices": "live", "positions": [{"ticker": "ZZZQ"}]})
    monkeypatch.setattr(web, "agent_trading_stops", lambda: {"stops": [{"ticker": "ZZZQ", "stop_price": 2.3}]})
    assert phone.get("/positions").json() == {"prices": "live", "positions": [{"ticker": "ZZZQ", "stop_price": 2.3}]}


def test_the_phone_makes_the_same_signature():
    """The other half is in mobile/scripts/test-trading.mjs."""
    msg = approvals.decision_message("approve", "abc123def456", "Buy 10 shares of ZZZQ, at most $2.50 each", "c-1")
    assert approvals.sign("test-key", msg) == "1f0956687be318342c96990a7501134929f08d48d2e6cea9cf207e5be462ddda"


def test_phone_alert_switch(client, bot, monkeypatch):
    from app.agent_trading.phone_alert import AlertFailed, PhoneAlert
    said = []
    path = bot.folder / "phone_alert.json"
    monkeypatch.setattr(web, "_phone_alert", lambda: PhoneAlert(path, send=lambda t, n: said.append(t)))
    base = "/api/agent-trading/phones"
    assert client.get(base).json()["alert_on"] is False
    assert client.post(f"{base}/alert/on").json() == {"alert_on": True}
    assert client.get(base).json()["alert_on"] is True and len(said) == 1
    assert client.post(f"{base}/alert/off").json() == {"alert_on": False}

    def broken(t, n):
        raise AlertFailed("click Allow")
    monkeypatch.setattr(web, "_phone_alert", lambda: PhoneAlert(path, send=broken))
    r = client.post(f"{base}/alert/on")
    assert r.status_code == 409 and r.json()["detail"] == "click Allow"
