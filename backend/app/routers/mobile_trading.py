"""Agent Trading on the phone: see the bot's orders, and Approve or Reject them.

The one place where the phone does more than read. How it proves itself, beyond the device token
every call carries, is in services/phone_approvals.py. What happens after an Approve is exactly
what happens on the web page: routers/agent_trading._approve_proposal, with its own guards (paused
or halted, too old, already being placed).

Before that the phone's route turns away an order that couldn't be placed anyway, so that a tap at
a bad moment leaves the order waiting instead of using the approval up.

Errors carry {code, message}: the phone shows the message and acts on the code. A demo-mode
request is refused: these are the real orders whichever data the phone is showing.
"""
from __future__ import annotations

import datetime
import logging
from typing import Literal, Optional

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from app.agent_trading.phone_alert import AlertFailed
from app.config import settings
from app.database import _is_demo_request, get_real_db
from app.models import DeviceToken
from app.routers import agent_trading as web
from app.routers.mobile import require_device_token
from app.services import phone_approvals as approvals

logger = logging.getLogger(__name__)

# place_approved_proposal refuses anything older (its max_age_minutes; a test compares the two).
APPROVE_WITHIN_MIN = 120.0
# "approved" is an order whose placement was cleanly refused by Robinhood: it can be tried again.
ACTIONABLE = ("pending", "approved")
HISTORY_DAYS = 7
HISTORY_MAX = 10


def _refuse(status: int, code: str, message: str) -> HTTPException:
    return HTTPException(status_code=status, detail={"code": code, "message": message})


def trading_device(request: Request, device: DeviceToken = Depends(require_device_token)) -> DeviceToken:
    if settings.DEMO_LOCKED or _is_demo_request(request):
        raise _refuse(403, "demo", "Agent Trading is about your real account, so it is off in demo mode.")
    return device


router = APIRouter(prefix="/api/mobile/trading", tags=["mobile"])


# ---------------------------------------------------------------- reading

def _now() -> datetime.datetime:
    return datetime.datetime.now(datetime.timezone.utc)


def _parse(ts: Optional[str]) -> Optional[datetime.datetime]:
    try:
        t = datetime.datetime.fromisoformat(str(ts).replace("Z", "+00:00"))
    except ValueError:
        return None
    return t if t.tzinfo else t.replace(tzinfo=datetime.timezone.utc)


def _deadline(p) -> Optional[datetime.datetime]:
    """The last moment an Approve can still place this order. None if its age is unknown, which
    counts as too old."""
    made = _parse(p.created_at)
    if made is None:
        return None
    ends = made + datetime.timedelta(minutes=APPROVE_WITHIN_MIN)
    expires = _parse(p.expires_at) if p.expires_at else None
    return min(ends, expires) if expires else ends


def _seconds_left(p) -> int:
    ends = _deadline(p)
    return max(0, int((ends - _now()).total_seconds())) if ends else 0


def _state(p) -> str:
    """What became of an order, in the phone's vocabulary."""
    if p.status in ACTIONABLE:
        if _seconds_left(p) > 0:
            return "waiting" if p.status == "pending" else "try_again"
        return "expired" if p.status == "pending" else "not_placed"
    if p.status in ("placing", "unknown", "rejected", "expired"):
        return p.status
    broker = (p.placed_state or "").lower()
    if broker == "partially_filled":
        return "partly_filled"
    if broker in web._EXECUTED:
        return "filled"
    if broker in web._TERMINAL_UNFILLED:
        return "unfilled"
    return "unknown" if broker == "unknown" else "sent"


def _order_out(p) -> dict:
    state = _state(p)
    return {
        "id": p.id,
        "ticker": p.ticker,
        "side": p.side,
        "terms": approvals.order_terms(p),
        "about": round(p.est_notional, 2) if p.est_notional else None,
        "why": p.rationale or "",
        "cautions": list(p.guardrail_notes or []),
        "state": state,
        "seconds_left": _seconds_left(p) if state in ("waiting", "try_again") else 0,
        "created_at": p.created_at,
        "decided_at": p.decided_at,
    }


def _bot() -> dict:
    from app.agent_trading.robinhood_agent import connection_status
    run = web._run_state()
    return {
        "state": run["run_state"],                      # active | paused | halted
        "connected": bool(connection_status(web._agent_store())["connected"]),
        "places_orders": bool(settings.AGENT_TRADING_ARMED),
        "automatic": bool(settings.AGENT_TRADING_AUTORUN),
        "daily_time_et": settings.AGENT_TRADING_AUTORUN_TIME,
    }


@router.get("")
def overview(device: DeviceToken = Depends(trading_device)):
    """Orders waiting, what became of recent ones, and whether the bot is running. Files only,
    no call to Robinhood, so it answers at once."""
    since = _now() - datetime.timedelta(days=HISTORY_DAYS)
    orders = [_order_out(p) for p in web._proposal_store().list()]
    waiting = [o for o in orders if o["state"] in ("waiting", "try_again")]
    recent = [o for o in orders if o not in waiting
              and (_parse(o["decided_at"] or o["created_at"]) or since) > since]
    return {
        "as_of": _now().isoformat(),
        "can_approve": approvals.key_for(device.id) is not None,
        "bot": _bot(),
        "waiting": waiting,
        "recent": recent[:HISTORY_MAX],
    }


@router.get("/positions")
def positions(device: DeviceToken = Depends(trading_device)):
    """What the bot holds, at Robinhood's current prices when it can be read."""
    held = web.agent_trading_positions()
    stops = {s["ticker"]: s.get("stop_price") for s in web.agent_trading_stops()["stops"]}
    return {
        "prices": held["prices"],
        "positions": [{**p, "stop_price": stops.get(p["ticker"])} for p in held["positions"]],
    }


def _find(order_id: str):
    p = next((x for x in web._proposal_store().list() if x.id == order_id), None)
    if p is None:
        raise _refuse(404, "gone", "That order is no longer on your laptop.")
    return p


@router.get("/orders/{order_id}")
def order(order_id: str, device: DeviceToken = Depends(trading_device)):
    """One order as it stands. For a placed one this asks Robinhood whether it has filled."""
    p = _find(order_id)
    if _state(p) in ("sent", "partly_filled"):
        try:
            web.agent_trading_order_status(order_id)
        except HTTPException:
            pass                                        # what we last knew still stands
        p = _find(order_id)
    return _order_out(p)


# ---------------------------------------------------------------- deciding

class ChallengeOut(BaseModel):
    device_id: int
    challenge: str


@router.post("/challenge", response_model=ChallengeOut)
def challenge(device: DeviceToken = Depends(trading_device)):
    return ChallengeOut(device_id=device.id, challenge=approvals.new_challenge(device.id))


class Proof(BaseModel):
    challenge: str = Field(..., min_length=1, max_length=100)
    signature: str = Field(..., min_length=64, max_length=64)
    model_config = {"extra": "forbid"}


@router.post("/turn-on")
def turn_on(body: Proof, device: DeviceToken = Depends(trading_device)):
    """The phone has scanned the code on the laptop's Agent Trading page."""
    if not approvals.finish_setup(device.id, body.challenge, body.signature):
        raise _refuse(403, "setup_failed", "That code didn't work. Codes last 5 minutes and belong to one "
                                           "phone. Show a new one on your laptop and scan it again.")
    logger.info("phone %s may now approve orders", device.id)
    return {"can_approve": True}


class Decision(Proof):
    action: Literal["approve", "reject"]


def _check_can_place(p) -> None:
    """Raise if an Approve now couldn't place this order. It stays waiting."""
    if web._live_broker() is None:
        raise _refuse(409, "not_connected", "Your laptop isn't connected to Robinhood for trading, so nothing "
                                            "was sent. The order is still waiting.")
    s = web._store().load()
    if s.paused:
        raise _refuse(409, "paused", "The bot is paused, so nothing was sent. The order is still waiting.")
    if s.halted and p.side != "sell":
        raise _refuse(409, "halted", "The bot has stopped buying after a loss, so nothing was sent.")


@router.post("/orders/{order_id}/decide")
def decide(order_id: str, body: Decision, device: DeviceToken = Depends(trading_device)):
    """Approve or reject. An Approve sends the order to Robinhood.

    ``outcome`` is the order's state afterwards. "unknown" means Robinhood may have it: nobody
    should try again before looking there."""
    if approvals.key_for(device.id) is None:
        raise _refuse(403, "not_allowed", "This phone can't approve orders yet. Turn it on from the Agent "
                                          "Trading page on your laptop.")
    fresh = approvals.take_challenge(device.id, body.challenge)
    p = _find(order_id)
    if not approvals.decision_is_genuine(device.id, body.action, p.id, approvals.order_terms(p),
                                         body.challenge, body.signature):
        raise _refuse(403, "bad_signature", "Your laptop couldn't confirm this came from your phone, or the "
                                            "order has changed. Nothing was sent.")
    if not fresh:
        raise _refuse(409, "too_slow", "That took too long. Nothing was sent. Try again.")

    state = _state(p)
    if state == "expired" or state == "not_placed":
        raise _refuse(409, "expired", "This order is too old, so its price is out of date. Nothing was sent.")
    if state != "waiting" and not (state == "try_again" and body.action == "approve"):
        raise _refuse(409, "already_decided", "This order has already been dealt with.")

    who = f"phone:{device.id}"
    if body.action == "reject":
        try:
            web._proposal_store().decide(order_id, "reject", by=who)
        except (KeyError, ValueError):
            raise _refuse(409, "already_decided", "This order has already been dealt with.")
        return {"outcome": "rejected", "reason": "", "order": _order_out(_find(order_id))}

    _check_can_place(p)
    reason = ""
    try:
        res = web._approve_proposal(order_id, by=who)
        reason = "" if res.get("ok") else str(res.get("reason") or "")
    except HTTPException as e:
        if e.status_code != 502:
            raise _refuse(409, "already_decided", "This order has already been dealt with.")
        # Something broke around the placement itself, so it may or may not have gone.
        reason = str(e.detail)
    out = _order_out(_find(order_id))
    if out["state"] == "placing":
        out["state"] = "unknown"
    return {"outcome": out["state"], "reason": reason[:300], "order": out}


# ---------------------------------------------------------------- the laptop's side

laptop_router = APIRouter(prefix="/api/agent-trading/phones", tags=["agent-trading"])


def _paired(db: Session) -> list[DeviceToken]:
    return (db.query(DeviceToken)
            .filter(DeviceToken.token_hash.isnot(None), DeviceToken.revoked_at.is_(None))
            .order_by(DeviceToken.last_seen_at.desc()).all())


@laptop_router.get("")
def phones(db: Session = Depends(get_real_db)):
    on = approvals.enabled_devices()
    return {"phones": [{
        "id": d.id, "label": d.label or f"Phone {d.id}",
        "last_seen_at": d.last_seen_at.isoformat() + "Z" if d.last_seen_at else None,
        "can_approve": d.id in on,
        "allowed_at": on.get(d.id),
    } for d in _paired(db)], "alert_on": web._phone_alert().on}


@laptop_router.post("/alert/{action}")
def phone_alert(action: Literal["on", "off", "test"]):
    """The iPhone alert through Reminders (agent_trading/phone_alert.py). "on" sends a test first."""
    alert = web._phone_alert()
    try:
        {"on": alert.turn_on, "off": alert.turn_off, "test": alert.test}[action]()
    except AlertFailed as e:
        raise HTTPException(409, str(e)) from e
    return {"alert_on": alert.on}


@laptop_router.post("/{device_id}/allow")
def allow(device_id: int, db: Session = Depends(get_real_db)):
    """A QR code for that phone to scan. Nothing changes until it does."""
    if device_id not in {d.id for d in _paired(db)}:
        raise HTTPException(404, "That phone isn't paired.")
    key, expires = approvals.start_setup(device_id)
    return {
        "expires_at": datetime.datetime.fromtimestamp(expires, datetime.timezone.utc).isoformat(),
        "qr_data_url": approvals.qr_png_data_url(f"tuskledger://approvals?phone={device_id}&key={key}"),
    }


@laptop_router.post("/{device_id}/stop")
def stop(device_id: int):
    approvals.turn_off(device_id)
    return {"can_approve": False}
