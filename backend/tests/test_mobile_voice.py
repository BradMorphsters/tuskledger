"""The phone's spoken questions: /api/mobile/voice/*. The speech engine is
replaced by a stand-in; these tests never load a model."""
from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

from app.database import get_db, get_real_db
from app.dependencies import require_auth
from app.main import app
from app.routers import mobile
from app.services import voice

URL = "/api/mobile/voice"
WAV = b"RIFF\x24\x00\x00\x00WAVEfmt "


@pytest.fixture()
def client(db):
    for dep in (get_db, get_real_db):
        app.dependency_overrides[dep] = lambda: db
    app.dependency_overrides[require_auth] = lambda: None
    try:
        yield TestClient(app)
    finally:
        app.dependency_overrides.clear()


@pytest.fixture()
def hdr(client):
    code = client.post("/api/mobile/pair/start").json()["code"]
    claim = client.post("/api/mobile/pair/claim", json={"code": code, "label": "pytest phone"})
    return {"X-Device-Token": claim.json()["token"]}


@pytest.fixture()
def engine(monkeypatch):
    state = {"enabled": True, "stt_available": True}
    monkeypatch.setattr(voice, "status", lambda: state)
    monkeypatch.setattr(voice, "transcribe", lambda wav: f"{len(wav)} bytes")
    return state


def test_needs_a_paired_phone(client, engine):
    assert client.get(f"{URL}/status").status_code == 401
    assert client.post(f"{URL}/transcribe", content=WAV).status_code == 401


def test_transcribes(client, hdr, engine):
    assert client.get(f"{URL}/status", headers=hdr).json() == {"can_transcribe": True}
    r = client.post(f"{URL}/transcribe", content=WAV, headers=hdr)
    assert r.status_code == 200 and r.json() == {"text": f"{len(WAV)} bytes"}


@pytest.mark.parametrize("missing", ["enabled", "stt_available"])
def test_off_when_voice_is_off_or_not_installed(client, hdr, engine, missing):
    engine[missing] = False
    assert client.get(f"{URL}/status", headers=hdr).json() == {"can_transcribe": False}
    assert client.post(f"{URL}/transcribe", content=WAV, headers=hdr).status_code == 503


def test_refuses_what_is_not_a_short_recording(client, hdr, engine, monkeypatch):
    assert client.post(f"{URL}/transcribe", content=b"", headers=hdr).status_code == 400
    assert client.post(f"{URL}/transcribe", content=b"hello", headers=hdr).status_code == 400
    monkeypatch.setattr(mobile, "_VOICE_MAX_BYTES", 10)
    assert client.post(f"{URL}/transcribe", content=WAV, headers=hdr).status_code == 413


def test_an_engine_failure_is_a_plain_error(client, hdr, engine, monkeypatch):
    def broken(_):
        raise RuntimeError("/private/path")
    monkeypatch.setattr(voice, "transcribe", broken)
    r = client.post(f"{URL}/transcribe", content=WAV, headers=hdr)
    assert r.status_code == 500 and "/private" not in r.text
