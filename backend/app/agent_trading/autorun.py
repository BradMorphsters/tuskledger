"""Automatic cycles — check that everything is current, then look for trades. Never places.

A cycle only ever QUEUES orders for the owner's Approve; this module decides *when* to run one
and whether it is safe to. Two entry points, both called by the backend's scheduler:

* ``run_once("scheduled")`` — once each market morning.
* ``watch()`` — every so often during market hours: run a cycle when something changed that
  can produce an order — a held name fell to its stop, or a research rating changed.

Before any cycle, the readiness checks:

* **Blocking** — the market is open, Robinhood is connected, the loop isn't paused, and the
  account read is clean (the cycle itself refuses a read it can't trust). If one fails, the
  run is skipped and the reason recorded. Nothing else happens.
* **Advisory** — price cache age and overdue research. These never stop a run, because the
  cycle's own gates already refuse to BUY a name with stale inputs while still letting exits
  and stops through; a stale research file must not mute a stop-loss. They are reported so the
  owner knows what is holding buys back.

Everything outside is injected through :class:`Env`, so this is testable with no broker, no
clock and no scheduler.
"""
from __future__ import annotations

import hashlib
import json
import os
import tempfile
import threading
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Callable, Optional

_RUN_LOCK = threading.Lock()          # one automatic run at a time
KEEP_RUNS = 40


@dataclass
class Check:
    name: str
    ok: bool
    detail: str
    blocking: bool = True


@dataclass
class Env:
    """What a run needs from the outside world. All callables; all replaceable in tests."""

    now_iso: Callable[[], str]
    market_session: Callable[[], tuple]            # ("open" | "pre_market" | "closed", reason)
    connected: Callable[[], bool]
    load_state: Callable[[], object]               # AgentState (paused / halted)
    load_entities: Callable[[], list]              # research entities of the active domain
    load_prices: Callable[[], dict]                # price cache {ticker: {fetched_at, ...}}
    now_epoch: Callable[[], float]
    run_cycle: Callable[[], dict]                  # runs one cycle; raises CycleRefused
    read_snapshot: Callable[[], object]            # live AccountState (for the stop watch)
    load_stops: Callable[[], object]               # StopBook
    stop_pct: float = 0.0
    notify: Callable[[str, str], None] = lambda title, body: None
    order_waiting: Callable[[], None] = lambda: None    # alert the owner's phone
    max_price_age_hours: float = 48.0


class CycleRefused(Exception):
    """The cycle declined to run (an account read it couldn't trust, an empty research list…)."""


# --------------------------------------------------------------------------- checks (pure)

def _overdue(ent: dict, today: str) -> bool:
    nd = (ent.get("review") or {}).get("next_due")
    return bool(nd) and str(nd) < today


def blocking_checks(env: Env) -> list[Check]:
    session, why = env.market_session()
    state = env.load_state()
    return [
        Check("market_open", session == "open",
              "the market is open" if session == "open" else f"the market is closed ({why})"),
        Check("connected", bool(env.connected()),
              "Robinhood is connected" if env.connected() else "Robinhood is not connected"),
        Check("not_paused", not getattr(state, "paused", False),
              "the loop is running" if not getattr(state, "paused", False)
              else "the loop is paused — click Resume to let automatic runs go ahead"),
    ]


def advisory_checks(env: Env, held: Optional[set] = None) -> list[Check]:
    today = env.now_iso()[:10]
    entities = [e for e in (env.load_entities() or []) if e.get("ticker")]
    overdue = sorted((e.get("ticker") or "").upper() for e in entities if _overdue(e, today))
    n = len(entities)
    if not overdue:
        research = Check("research_current", True, f"all {n} research reviews are current", False)
    else:
        held_overdue = sorted(set(overdue) & {t.upper() for t in (held or set())})
        extra = f", including {', '.join(held_overdue)} that you hold" if held_overdue else ""
        research = Check("research_current", False,
                         f"{len(overdue)} of {n} research reviews are overdue{extra} — "
                         "no new buys of those names until they are reviewed", False)
    prices = env.load_prices() or {}
    stamps = [float(v.get("fetched_at")) for v in prices.values()
              if isinstance(v, dict) and v.get("fetched_at")]
    if not stamps:
        price = Check("prices_fresh", False, "no price history has been fetched yet", False)
    else:
        age_h = (env.now_epoch() - max(stamps)) / 3600.0
        price = Check("prices_fresh", age_h <= env.max_price_age_hours,
                      f"price history last refreshed {age_h:.0f}h ago"
                      + ("" if age_h <= env.max_price_age_hours else " — older than it should be"),
                      False)
    return [research, price]


def research_fingerprint(entities: list) -> str:
    """A hash of what the Analyst ranks on. Changes only when a rating or a review date does —
    not when the file is rewritten with a fresh price, which happens every few hours."""
    rows = sorted(
        ((e.get("ticker") or "").upper(),
         (e.get("scores") or {}).get("conviction"),
         (e.get("scores") or {}).get("upside"),
         (e.get("review") or {}).get("next_due"))
        for e in (entities or []) if e.get("ticker"))
    return hashlib.sha1(json.dumps(rows, default=str).encode()).hexdigest()[:16]


def stops_hit(snapshot, book, stop_pct: float) -> list[str]:
    """Held tickers whose live price is at or below their stop price."""
    if not stop_pct or stop_pct <= 0 or book is None:
        return []
    out = []
    for t, pos in (getattr(snapshot, "positions", None) or {}).items():
        ref = book.price_for(t)
        px = float((snapshot.prices or {}).get(t) or 0.0)
        if pos.qty > 0 and ref > 0 and 0 < px <= ref * (1 - stop_pct):
            out.append(t.upper())
    return sorted(out)


# --------------------------------------------------------------------------- record

@dataclass
class AutorunRecord:
    research_fingerprint: str = ""
    stop_triggers: dict = field(default_factory=dict)   # "YYYY-MM-DD" -> [tickers already acted on]
    runs: list = field(default_factory=list)            # newest last


class AutorunStore:
    def __init__(self, path: str | Path):
        self.path = Path(path)

    def load(self) -> AutorunRecord:
        try:
            d = json.loads(self.path.read_text())
            return AutorunRecord(
                research_fingerprint=str(d.get("research_fingerprint") or ""),
                stop_triggers=d.get("stop_triggers") if isinstance(d.get("stop_triggers"), dict) else {},
                runs=d.get("runs") if isinstance(d.get("runs"), list) else [])
        except (OSError, json.JSONDecodeError, AttributeError):
            return AutorunRecord()

    def save(self, rec: AutorunRecord) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp = tempfile.mkstemp(dir=str(self.path.parent), suffix=".tmp")
        try:
            with os.fdopen(fd, "w") as fh:
                json.dump(asdict(rec), fh, indent=2)
            os.replace(tmp, self.path)
        finally:
            if os.path.exists(tmp):
                os.unlink(tmp)


# --------------------------------------------------------------------------- run

def run_once(trigger: str, env: Env, store: AutorunStore, *, detail: str = "") -> dict:
    """Check readiness, then run one cycle. Returns the run row (also appended to the record).

    ``outcome`` is one of: ``skipped`` (a blocking check failed or the cycle refused),
    ``nothing`` (ran, no order to approve), ``queued`` (orders are waiting for Approve),
    ``error``. It never places an order — the cycle it calls can only queue."""
    if not _RUN_LOCK.acquire(blocking=False):
        return {"trigger": trigger, "outcome": "skipped", "reason": "another automatic run is in progress"}
    try:
        row = {"ts": env.now_iso(), "trigger": trigger, "detail": detail,
               "outcome": "", "reason": "", "queued": 0, "tickers": [], "checks": []}
        checks = blocking_checks(env)
        failed = [c for c in checks if not c.ok]
        if failed:
            row.update(outcome="skipped", reason="; ".join(c.detail for c in failed),
                       checks=[asdict(c) for c in checks])
            return _finish(row, env, store)
        try:
            out = env.run_cycle()
        except CycleRefused as e:
            checks.append(Check("account_read", False, str(e)))
            row.update(outcome="skipped", reason=str(e), checks=[asdict(c) for c in checks])
            return _finish(row, env, store, notify_skip=True)
        except Exception as e:  # noqa: BLE001 — a broken run must be recorded, not vanish
            row.update(outcome="error", reason=f"{type(e).__name__}: {e}",
                       checks=[asdict(c) for c in checks])
            return _finish(row, env, store, notify_skip=True)
        checks.append(Check("account_read", True, "the account read is clean"))
        held = {s.get("ticker", "") for s in (out.get("stops") or [])}
        checks += advisory_checks(env, held)
        proposals = out.get("proposals") or []
        row.update(
            outcome="queued" if proposals else "nothing",
            queued=len(proposals),
            tickers=[f"{p.get('side')} {p.get('ticker')}" for p in proposals],
            reason=("" if proposals else "no order to propose"),
            checks=[asdict(c) for c in checks],
        )
        return _finish(row, env, store)
    finally:
        _RUN_LOCK.release()


def _finish(row: dict, env: Env, store: AutorunStore, *, notify_skip: bool = False) -> dict:
    rec = store.load()
    rec.runs = (rec.runs + [row])[-KEEP_RUNS:]
    if row["outcome"] in ("queued", "nothing"):
        rec.research_fingerprint = research_fingerprint(env.load_entities())
    try:
        store.save(rec)
    except OSError:
        pass
    try:
        if row["outcome"] == "queued":
            n = row["queued"]
            env.notify("Tusk Ledger: order to approve" if n == 1 else f"Tusk Ledger: {n} orders to approve",
                       ", ".join(row["tickers"]) + " — open Agent Trading to approve or reject.")
            env.order_waiting()
        elif notify_skip and row["trigger"] == "scheduled":
            env.notify("Tusk Ledger: trading run skipped", row["reason"][:180])
    except Exception:  # noqa: BLE001 — a notification must never break a run
        pass
    return row


def watch(env: Env, store: AutorunStore) -> Optional[dict]:
    """Between the daily runs: run a cycle only if something changed that could produce an order.
    Returns the run row, or None when there was nothing to do. Quiet when a blocking check fails
    (the morning run already said so)."""
    if any(not c.ok for c in blocking_checks(env)):
        return None
    rec = store.load()
    fp = research_fingerprint(env.load_entities())
    if rec.research_fingerprint and fp != rec.research_fingerprint:
        return run_once("research_changed", env, store, detail="a research rating or review date changed")
    if not rec.research_fingerprint:
        rec.research_fingerprint = fp          # first sight: remember it, don't treat as a change
        try:
            store.save(rec)
        except OSError:
            pass
    try:
        snapshot = env.read_snapshot()
    except Exception:  # noqa: BLE001 — a failed look is not a trigger
        return None
    if getattr(snapshot, "issues", ()):
        return None
    today = env.now_iso()[:10]
    done = set(rec.stop_triggers.get(today) or [])
    hit = [t for t in stops_hit(snapshot, env.load_stops(), env.stop_pct) if t not in done]
    if not hit:
        return None
    rec.stop_triggers = {today: sorted(done | set(hit))}     # one run per name per day
    try:
        store.save(rec)
    except OSError:
        pass
    return run_once("stop_hit", env, store, detail=f"{', '.join(hit)} at or below its stop price")
