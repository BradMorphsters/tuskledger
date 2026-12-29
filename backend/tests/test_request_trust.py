"""Who gets in without a login, and which browser-borne requests are refused.

Regressions for the December 2026 security pass: DEV_BYPASS_AUTH and the demo
cookie used to cover every device on the Wi-Fi, and any website could POST to
the API through the user's browser. Reaching /approve matters most, because an
armed backend places a real order from it.
"""
from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

from app.config import settings
from app.database import get_db, get_real_db
from app.main import app
from app.routers import agent_trading

LAN = {"base_url": "http://192.168.1.10:8000", "client": ("192.168.1.66", 5000)}
TAILSCALE = {"base_url": "http://100.101.102.103:8000", "client": ("100.101.102.104", 5000)}
APPROVE = "/api/agent-trading/proposals/nope/approve"


@pytest.fixture()
def make(db, monkeypatch, tmp_path):
    for k, v in {"DEMO_LOCKED": False, "DEMO_ENABLED": True, "DEV_BYPASS_AUTH": True,
                 "TRUST_LAN_CLIENTS": False, "ALLOWED_HOSTS": "", "PLAID_ENV": "sandbox",
                 "PLAID_WEBHOOK_VERIFY": False, "AGENT_TRADING_ARMED": False,
                 "AGENT_TRADING_PROPOSALS": str(tmp_path / "proposals.json")}.items():
        monkeypatch.setattr(settings, k, v)
    app.dependency_overrides[get_db] = lambda: db
    app.dependency_overrides[get_real_db] = lambda: db
    yield lambda **kw: TestClient(app, **kw)
    app.dependency_overrides.clear()


# ── The laptop keeps its no-login behaviour ────────────────────────────
def test_laptop_bypass_still_works(make):
    c = make()
    assert c.get("/api/accounts/").status_code == 200
    assert c.get("/api/auth/status").json()["authenticated"] is True
    # 404 = reached the handler, which has no such proposal
    assert c.post(APPROVE).status_code == 404


@pytest.mark.parametrize("origin", [
    "http://localhost:3000", "http://127.0.0.1:3000", "http://localhost:8000"])
def test_laptop_ui_can_write(make, origin):
    # Vite rewrites Host to the API port, so Origin and Host differ here.
    r = make(base_url="http://127.0.0.1:8000").post(APPROVE, headers={"Origin": origin})
    assert r.status_code == 404


# ── Other devices ──────────────────────────────────────────────────────
@pytest.mark.parametrize("cookies", [{}, {"fintrack_mode": "demo"}])
@pytest.mark.parametrize("bypass", [True, False])
@pytest.mark.parametrize("device", [LAN, TAILSCALE])
def test_other_device_needs_a_login(make, monkeypatch, bypass, cookies, device):
    monkeypatch.setattr(settings, "DEV_BYPASS_AUTH", bypass)
    c = make(**device, cookies=cookies)
    assert c.get("/api/accounts/").status_code == 401
    assert c.post(APPROVE).status_code == 401
    assert c.post("/api/mobile/pair/start").status_code == 401


def test_lan_device_is_told_to_log_in(make):
    assert make(**LAN).get("/api/auth/status").json()["authenticated"] is False


def test_lan_device_cannot_claim_first_run_setup(make):
    body = {"username": "intruder", "password": "longenough123"}
    assert make(**LAN).post("/api/auth/setup/start", json=body).status_code == 403
    assert make(**LAN).post("/api/auth/setup/verify", json={"code": "123456"}).status_code == 403


@pytest.mark.parametrize("header", [
    {"X-Forwarded-For": "192.168.1.66"},
    {"X-Forwarded-For": "127.0.0.1, 192.168.1.66"},   # client-forged prefix
    {"CF-Connecting-IP": "203.0.113.9"},
    {"X-Forwarded-For": "garbage"},
    {"Forwarded": "for=192.168.1.66"},
])
def test_proxied_requests_are_not_the_laptop(make, header):
    assert make().get("/api/accounts/", headers=header).status_code == 401


def test_lan_client_cannot_forge_being_the_laptop(make):
    r = make(**LAN).get("/api/accounts/", headers={"X-Forwarded-For": "127.0.0.1"})
    assert r.status_code == 401


def test_trust_lan_clients_opt_in_is_private_addresses_only(make, monkeypatch):
    monkeypatch.setattr(settings, "TRUST_LAN_CLIENTS", True)
    assert make(**LAN).get("/api/accounts/").status_code == 200
    assert make(client=("8.8.8.8", 5)).get("/api/accounts/").status_code == 401


def test_demo_cookie_is_not_a_login_for_trading(make, monkeypatch):
    """Even on the laptop: trading state is real in demo mode."""
    monkeypatch.setattr(settings, "DEV_BYPASS_AUTH", False)
    c = make(cookies={"fintrack_mode": "demo"})
    assert c.get("/api/accounts/").status_code == 200
    assert c.post(APPROVE).status_code == 401
    assert c.get("/api/agent-trading/sleeve").status_code == 401


def test_phone_app_still_pairs_and_syncs(make):
    """Laptop issues the code; the phone claims and syncs over the LAN."""
    code = make().post("/api/mobile/pair/start").json()["code"]
    for base in ("http://192.168.1.10:8000", "http://my-mac.local:8000"):
        phone = make(base_url=base, client=("192.168.1.50", 5000))
        if code:
            r = phone.post("/api/mobile/pair/claim", json={"code": code})
            assert r.status_code == 200
            token, code = r.json()["token"], None
        assert phone.get("/api/mobile/sync").status_code == 401
        assert phone.get("/api/mobile/sync", headers={"X-Device-Token": token}).status_code == 200


# ── Hostile web pages in the laptop's own browser ──────────────────────
@pytest.mark.parametrize("origin", [
    "https://evil.example", "null", "http://localhost:9999",
    "http://192.168.1.66:3000", "http://localhost.evil.example:3000", "http://[bad"])
def test_cross_site_writes_are_refused(make, monkeypatch, origin):
    monkeypatch.setattr(agent_trading, "_proposal_store",
                        lambda: pytest.fail("cross-site request reached the handler"))
    assert make().post(APPROVE, headers={"Origin": origin}).status_code == 403


@pytest.mark.parametrize("host", ["evil.example:8000", "127.0.0.1.evil.example", "localhost.evil.example"])
def test_dns_rebinding_is_refused(make, host):
    r = make().get("/api/accounts/", headers={"Host": host})
    assert r.status_code == 403
    assert r.json()["code"] == "untrusted_request"


def test_allowed_hosts_lets_a_tunnel_domain_through(make, monkeypatch):
    monkeypatch.setattr(settings, "ALLOWED_HOSTS", "tusk.example.com")
    c = make(base_url="https://tusk.example.com")
    assert c.get("/api/health").status_code == 200
    r = c.post("/api/view/readonly", headers={"Origin": "https://tusk.example.com"})
    assert r.status_code == 200


def test_lan_page_origin_gets_no_cors_grant(make):
    r = make().get("/api/health", headers={"Origin": "http://192.168.1.66:3000"})
    assert "access-control-allow-origin" not in r.headers


def test_ui_cannot_be_framed(make):
    r = make().get("/api/health")
    assert r.headers["x-frame-options"] == "DENY"
    assert "frame-ancestors 'none'" in r.headers["content-security-policy"]


# ── Public demo and webhooks ───────────────────────────────────────────
def test_public_demo_is_unchanged(make, monkeypatch):
    monkeypatch.setattr(settings, "DEMO_LOCKED", True)
    c = make(base_url="https://demo.tuskledger.com", client=("203.0.113.9", 5))
    assert c.get("/api/auth/status").json()["authenticated"] is True
    assert c.get("/api/accounts/", headers={"X-Forwarded-For": "203.0.113.9"}).status_code == 200
    assert c.get("/api/agent-trading/status").status_code == 200
    assert c.post(APPROVE).status_code == 403


def test_production_webhook_from_outside_needs_a_signature(make, monkeypatch):
    c = make(base_url="https://x.ngrok.app", client=("127.0.0.1", 5),
             headers={"X-Forwarded-For": "203.0.113.9"})
    assert c.post("/api/webhooks/plaid", json={}).status_code == 200  # sandbox
    monkeypatch.setattr(settings, "PLAID_ENV", "production")
    assert c.post("/api/webhooks/plaid", json={}).status_code == 401


def test_webhook_accepts_plaids_json_body(make):
    """Plaid posts application/json. The handler used to 422 on it."""
    body = {"webhook_type": "ITEM", "webhook_code": "ERROR", "item_id": "unknown-item"}
    r = make().post("/api/webhooks/plaid", json=body)
    assert r.status_code == 200
    assert r.json()["note"] == "unknown item_id"
    assert make().post("/api/webhooks/plaid", content=b"not json").status_code == 400


def test_database_and_backups_are_owner_only(tmp_path, monkeypatch):
    import sqlite3

    from app.services import db_backup

    live = tmp_path / "ledger.db"
    sqlite3.connect(live).close()
    old = tmp_path / "backups" / "ledger-pre-import.db"
    old.parent.mkdir()
    old.write_bytes(b"")
    live.chmod(0o644)
    old.chmod(0o644)
    monkeypatch.setattr(settings, "DATABASE_URL", f"sqlite:///{live}")
    db_backup.run_startup_backup()
    files = [live, *old.parent.glob("*.db")]
    assert len(files) == 3
    assert {f.stat().st_mode & 0o777 for f in files} == {0o600}


def test_pair_start_clears_expired_unclaimed_codes(make, db):
    import datetime

    from app.models import DeviceToken
    from app.utils import utcnow

    old = utcnow() - datetime.timedelta(days=30)
    db.add(DeviceToken(pairing_code="OLDCODE1", pairing_expires_at=old, created_at=old))
    db.add(DeviceToken(token_hash="x" * 64, label="phone", created_at=old))
    db.commit()
    assert make().post("/api/mobile/pair/start").status_code == 200
    rows = db.query(DeviceToken).all()
    assert sorted(bool(r.token_hash) for r in rows) == [False, True]  # new code + paired phone
    assert all(r.pairing_code != "OLDCODE1" for r in rows)
