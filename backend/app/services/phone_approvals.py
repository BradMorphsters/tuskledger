"""Which phones may approve the bot's orders, and proof that a tap came from one.

The device token (routers/mobile.py) is enough to READ on the home network, where it travels
unencrypted. It is not enough to spend money. Approving needs a second secret, the approval key:

  * The laptop makes it and shows it as a QR code on the Agent Trading page. The phone reads it
    with its camera, so the key itself never crosses the network. A phone has none until the
    owner does this, and the laptop can take it away again.
  * Each Approve or Reject is signed with it (HMAC-SHA256) over the action, the order, the exact
    words the phone showed, and a one-time challenge from this process. So someone who copied the
    device token, or a whole earlier request, can't approve anything, and an order whose terms
    differ from what was on the phone's screen is refused.

Keys are kept encrypted beside the bot's other files (backend/var, never committed). Challenges
live in memory: a restart only means the phone asks for a new one.
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import secrets
import threading
import time
from typing import Optional

SETUP_TTL_S = 300        # how long the QR code on the laptop works
CHALLENGE_TTL_S = 120    # from opening an order to finishing Face ID
_MAX_CHALLENGES = 16     # per phone; the oldest go first

_LOCK = threading.Lock()
_challenges: dict[int, dict[str, float]] = {}


def _store():
    from app.agent_trading.robinhood_agent import EncryptedJsonStore
    from app.agent_trading.state import resolve_state_path
    from app.config import settings
    return EncryptedJsonStore(
        resolve_state_path(settings.AGENT_TRADING_STATE).parent / "phone_approvals.json.enc")


# ---------------------------------------------------------------- which phones

def start_setup(device_id: int, *, now: Optional[float] = None) -> tuple[str, float]:
    """A new key for this phone, waiting for the phone to prove it has read it. A key already in
    use stays valid until then. Returns (key, expiry as epoch seconds)."""
    now = time.time() if now is None else now
    key = secrets.token_urlsafe(32)
    with _LOCK:
        store = _store()
        data = store.read()
        data.setdefault("pending", {})[str(device_id)] = {"key": key, "expires": now + SETUP_TTL_S}
        store.write(data)
    return key, now + SETUP_TTL_S


def finish_setup(device_id: int, challenge: str, mac: str, *, now: Optional[float] = None) -> bool:
    """The phone scanned the code: switch it on. False if the proof or the code is no good."""
    now = time.time() if now is None else now
    if not take_challenge(device_id, challenge, now=now):
        return False
    with _LOCK:
        store = _store()
        data = store.read()
        waiting = (data.get("pending") or {}).get(str(device_id))
        if not waiting or now >= float(waiting.get("expires") or 0):
            return False
        if not _same(sign(waiting["key"], setup_message(device_id, challenge)), mac):
            return False
        data["pending"].pop(str(device_id))
        data.setdefault("keys", {})[str(device_id)] = {"key": waiting["key"], "since": now}
        store.write(data)
    return True


def turn_off(device_id: int) -> None:
    with _LOCK:
        store = _store()
        data = store.read()
        for part in ("keys", "pending"):
            (data.get(part) or {}).pop(str(device_id), None)
        store.write(data)


def key_for(device_id: int) -> Optional[str]:
    return ((_store().read().get("keys") or {}).get(str(device_id)) or {}).get("key")


def enabled_devices() -> dict[int, float]:
    """Phone id → when it was allowed (epoch seconds)."""
    return {int(k): float(v.get("since") or 0) for k, v in (_store().read().get("keys") or {}).items()}


# ---------------------------------------------------------------- proof of a tap

def new_challenge(device_id: int, *, now: Optional[float] = None) -> str:
    now = time.time() if now is None else now
    challenge = secrets.token_urlsafe(24)
    with _LOCK:
        mine = {c: t for c, t in _challenges.get(device_id, {}).items() if t > now}
        for old in sorted(mine, key=mine.get)[: max(0, len(mine) - _MAX_CHALLENGES + 1)]:
            del mine[old]
        mine[challenge] = now + CHALLENGE_TTL_S
        _challenges[device_id] = mine
    return challenge


def take_challenge(device_id: int, challenge: str, *, now: Optional[float] = None) -> bool:
    """Use a challenge up. True once, for the phone it was given to, while it is fresh."""
    now = time.time() if now is None else now
    with _LOCK:
        expires = _challenges.get(device_id, {}).pop(challenge, None)
    return expires is not None and now < expires


def setup_message(device_id: int, challenge: str) -> str:
    return "\n".join(["tusk-approvals-on-v1", str(device_id), challenge])


def decision_message(action: str, order_id: str, terms: str, challenge: str) -> str:
    return "\n".join(["tusk-order-v1", action, order_id, terms, challenge])


def sign(key: str, message: str) -> str:
    """HMAC-SHA256, hex. The key is used as its text; mobile/src/trading/sign.ts does the same."""
    return hmac.new(key.encode(), message.encode(), hashlib.sha256).hexdigest()


def _same(a: str, b: str) -> bool:
    return hmac.compare_digest(a.encode(), b.encode())


def decision_is_genuine(device_id: int, action: str, order_id: str, terms: str,
                        challenge: str, mac: str) -> bool:
    key = key_for(device_id)
    return bool(key) and _same(sign(key, decision_message(action, order_id, terms, challenge)), mac)


# ---------------------------------------------------------------- words

def _qty(q: float) -> str:
    return f"{q:,.6f}".rstrip("0").rstrip(".")


def _price(p: float) -> str:
    return f"${p:,.2f}" if p >= 1 else "$" + f"{p:.4f}".rstrip("0")


def order_terms(p) -> str:
    """The order in one line, from the exact arguments that would be sent to the broker. The phone
    shows this line and signs it, so what the owner read is what gets placed."""
    a = p.order_args or {}
    verb = "Buy" if p.side == "buy" else "Sell"
    if a.get("amount") is not None:
        what = f"${float(a['amount']):,.2f} of {p.ticker}"
    else:
        q = float(a.get("quantity") if a.get("quantity") is not None else (p.qty or 0))
        what = f"{_qty(q)} {'share' if q == 1 else 'shares'} of {p.ticker}"
    if a.get("limit_price") is not None:
        edge = "at most" if p.side == "buy" else "at least"
        return f"{verb} {what}, {edge} {_price(float(a['limit_price']))} each"
    return f"{verb} {what} at the market price"


def qr_png_data_url(payload: str) -> str:
    import io

    import qrcode
    buf = io.BytesIO()
    qrcode.make(payload, box_size=6, border=2).save(buf, format="PNG")
    return "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode("ascii")
