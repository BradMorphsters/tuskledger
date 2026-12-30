"""Tell the owner's iPhone that an order is waiting, through a reminder.

The phone app can only alert when iOS lets it look, which may be after the order has expired. So
the Mac adds a reminder due a minute from now to a "Tusk Ledger" list, iCloud carries it to the
phone, and the phone alerts like for any reminder. A text to oneself would be simpler, but a
message you send yourself often arrives without an alert.

Off until the owner turns it on (Agent Trading page), which also makes macOS ask its one-time
permission question while they are there. The reminder names no stock and no amount.
"""
from __future__ import annotations

import datetime
import json
import subprocess
import sys
import threading
from pathlib import Path
from typing import Callable

LIST = "Tusk Ledger"
TITLE = "Approve trade in Tusk Ledger"        # also how earlier reminders of ours are recognised

# Text comes in as arguments, never pasted into the script. Earlier ones are ticked off first, so
# the list holds at most one open reminder.
SCRIPT = f'''on run argv
  set theTitle to item 1 of argv
  set theNote to item 2 of argv
  tell application "Reminders"
    if not (exists list "{LIST}") then make new list with properties {{name:"{LIST}"}}
    set theList to list "{LIST}"
    repeat with r in (get reminders of theList whose completed is false and name starts with "{TITLE}")
      set completed of r to true
    end repeat
    set due to (current date) + 60
    make new reminder at end of reminders of theList with properties {{name:theTitle, body:theNote, remind me date:due}}
  end tell
end run'''


class AlertFailed(Exception):
    """In words the owner can act on."""


def send(title: str, note: str, *, timeout: float = 100, run: Callable = subprocess.run) -> None:
    if sys.platform != "darwin":
        raise AlertFailed("Phone alerts need Tusk Ledger to run on a Mac.")
    try:
        res = run(["osascript", "-e", SCRIPT, title, note], capture_output=True, text=True, timeout=timeout)
    except subprocess.TimeoutExpired:
        raise AlertFailed("Reminders didn't answer. If macOS is asking for permission, click Allow, then try again.") from None
    except OSError as e:
        raise AlertFailed(f"Couldn't reach Reminders ({e}).") from e
    if res.returncode == 0:
        return
    said = (res.stderr or "").strip()
    if "-1743" in said:
        raise AlertFailed("macOS is blocking this. In System Settings, open Privacy & Security, then Automation, and allow Reminders for the app that runs Tusk Ledger.")
    raise AlertFailed(f"Reminders refused: {said[-200:] or 'no reason given'}")


class PhoneAlert:
    """The switch, kept beside the bot's other files."""

    def __init__(self, path: str | Path, send: Callable[[str, str], None] = send):
        self.path = Path(path)
        self._send = send

    @property
    def on(self) -> bool:
        try:
            return json.loads(self.path.read_text()).get("on") is True
        except (OSError, ValueError, AttributeError):
            return False

    def _save(self, on: bool) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.path.write_text(json.dumps({"on": on}))

    def turn_on(self) -> None:
        """Sends a test first; stays off if that fails."""
        self.test()
        self._save(True)

    def turn_off(self) -> None:
        self._save(False)

    def test(self) -> None:
        self._send(f"{TITLE}: test", "This is a test. No order is waiting.")

    def order_waiting(self, minutes: int, *, wait: bool = False) -> None:
        """An automatic run queued an order. Never raises, and doesn't hold the run up."""
        if not self.on:
            return
        by = (datetime.datetime.now() + datetime.timedelta(minutes=minutes)).strftime("%I:%M %p").lstrip("0")

        def go():
            try:
                self._send(f"{TITLE} by {by}", "Open Tusk Ledger, then the Trading tab.")
            except Exception as e:  # noqa: BLE001 — an alert must never break a run
                print(f"[agent-trading] phone alert not sent: {e}")
        t = threading.Thread(target=go, daemon=True)
        t.start()
        if wait:
            t.join()
