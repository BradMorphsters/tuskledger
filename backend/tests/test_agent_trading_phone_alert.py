"""The iPhone alert through Reminders. Nothing here runs osascript."""
from __future__ import annotations

import subprocess
from types import SimpleNamespace

import pytest

from app.agent_trading import phone_alert as pa


@pytest.fixture()
def mac(monkeypatch):
    monkeypatch.setattr(pa.sys, "platform", "darwin")


def test_text_is_passed_as_arguments_not_code(mac):
    calls = []
    pa.send('a " & quit', "note", run=lambda cmd, **k: calls.append(cmd) or SimpleNamespace(returncode=0, stderr=""))
    assert calls == [["osascript", "-e", pa.SCRIPT, 'a " & quit', "note"]]


def test_failures_say_what_to_do(mac):
    def slow(cmd, **k):
        raise subprocess.TimeoutExpired(cmd, 1)
    with pytest.raises(pa.AlertFailed, match="click Allow"):
        pa.send("t", "n", run=slow)
    with pytest.raises(pa.AlertFailed, match="Automation"):
        pa.send("t", "n", run=lambda *a, **k: SimpleNamespace(returncode=1, stderr="Not authorized (-1743)"))


def test_needs_a_mac(monkeypatch):
    monkeypatch.setattr(pa.sys, "platform", "linux")
    with pytest.raises(pa.AlertFailed, match="Mac"):
        pa.send("t", "n", run=lambda *a, **k: pytest.fail("ran"))


def test_the_switch(tmp_path):
    sent = []
    a = pa.PhoneAlert(tmp_path / "x" / "phone_alert.json", send=lambda t, n: sent.append(t))
    a.order_waiting(120, wait=True)
    assert not a.on and sent == []
    a.turn_on()
    a.order_waiting(120, wait=True)
    assert a.on and len(sent) == 2 and sent[1].startswith(pa.TITLE + " by ")
    a.turn_off()
    a.order_waiting(120, wait=True)
    assert len(sent) == 2


def test_stays_off_when_the_test_fails_and_never_breaks_a_run(tmp_path):
    def broken(t, n):
        raise pa.AlertFailed("no")
    a = pa.PhoneAlert(tmp_path / "p.json", send=broken)
    with pytest.raises(pa.AlertFailed):
        a.turn_on()
    assert not a.on
    a._save(True)
    a.order_waiting(120, wait=True)
