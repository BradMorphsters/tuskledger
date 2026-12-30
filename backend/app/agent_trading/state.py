"""Persistent policy state + reconciliation against the broker (the source of truth).

**Robinhood is the backbone.** Once the Agentic account is live, the broker snapshot
(positions, cash, value) is authoritative — we do not keep a parallel ledger we trust
over it. What we persist locally is only the policy/derived state Robinhood doesn't track
for us:

* the **equity high-water mark** behind the drawdown breaker (a restart must not reset an
  existing drawdown to zero), and
* the **halt / pause** flags (a tripped breaker stays tripped until a human re-arms it).

:func:`reconcile` folds the live snapshot together with that persisted state: it carries
the high-water mark forward, takes the day's trade count from our own decision log, and
flags **drift** — any gap between the positions our log expects and the positions the
broker actually reports (dividends, corporate actions, partial fills, manual trades,
rejects). Drift is surfaced, never silently corrected; the broker's numbers win.

Pure stdlib + a small atomic JSON store, so it tests without a DB or a live broker.
"""
from __future__ import annotations

import json
import os
import tempfile
import threading
from dataclasses import asdict, dataclass, field, replace
from datetime import datetime, timezone
from pathlib import Path
from typing import Optional

from .guardrails import AccountState

STATE_SCHEMA = 1

# One process-wide lock guarding the state file's read→modify→write. os.replace makes each WRITE
# atomic, but a transition like mark_halted()/rearm() is load()→replace()→save(): without this,
# two concurrent transitions can each read the same base and the last save wins, silently dropping
# the other's change (e.g. a halt flag clobbered by a peak update). Held across the whole sequence.
_STATE_LOCK = threading.Lock()


def resolve_state_path(configured: str) -> Path:
    """Where the policy-state file lives. Honors the configured path, else a default
    beside the decision log (``var/agent_trading/state.json``)."""
    if configured:
        return Path(configured).expanduser()
    return Path("var/agent_trading/state.json")


@dataclass
class AgentState:
    """The only state we own. Everything else is read from the broker each cycle."""

    equity_peak: float = 0.0
    halted: bool = False          # drawdown breaker tripped; needs human re-arm
    paused: bool = False          # manual pause
    strategy: str = ""            # active Analyst profile ("" → config default)
    last_reconciled: Optional[str] = None
    schema: int = STATE_SCHEMA


@dataclass
class DriftItem:
    ticker: str
    expected_qty: float           # what our decision log says we should hold
    actual_qty: float             # what the broker actually reports
    delta: float                  # actual - expected


@dataclass
class ReconcileResult:
    account_state: AccountState   # what the guardrails should reason over this cycle
    state: AgentState             # persisted state, updated (new peak, timestamp)
    drift: list[DriftItem] = field(default_factory=list)
    new_high: bool = False

    def drift_dicts(self) -> list[dict]:
        return [asdict(d) for d in self.drift]


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def reconcile(
    live: AccountState,
    state: AgentState,
    *,
    expected_positions: dict[str, float],
    executed_today: int,
    tol: float = 1e-6,
    now: Optional[str] = None,
) -> ReconcileResult:
    """Fold the live broker snapshot together with our persisted policy state.

    ``live`` is the source of truth for cash/positions/prices. We override only the two
    things the broker can't know: the high-water ``equity_peak`` (carried forward) and
    ``trades_today`` (derived from our own log, since the cap governs *our* placements).
    """
    value = live.total_value()
    prior_peak = state.equity_peak or 0.0
    # A snapshot whose value can't be trusted (see AccountState.issues) never moves the peak: an
    # overstated value would set a high-water mark the real account then "falls" from.
    trusted = not getattr(live, "issues", ())
    new_peak = max(prior_peak, value) if trusted else prior_peak
    new_high = trusted and value >= prior_peak and value > 0

    drift: list[DriftItem] = []
    tickers = set(expected_positions) | set(live.positions)
    for t in sorted(tickers):
        exp = float(expected_positions.get(t, 0.0))
        act = float(live.positions[t].qty) if t in live.positions else 0.0
        if abs(act - exp) > tol:
            drift.append(DriftItem(ticker=t, expected_qty=round(exp, 6),
                                   actual_qty=round(act, 6), delta=round(act - exp, 6)))

    account_state = AccountState(
        cash=live.cash,
        positions=live.positions,
        prices=live.prices,
        equity_peak=new_peak,
        trades_today=executed_today,
        settled_cash=live.settled_cash,
        issues=tuple(getattr(live, "issues", ()) or ()),
    )
    updated = replace(state, equity_peak=new_peak, last_reconciled=now or _now())
    return ReconcileResult(account_state=account_state, state=updated, drift=drift, new_high=new_high)


class StateStore:
    """Atomic JSON persistence for :class:`AgentState` (one small file beside the log)."""

    def __init__(self, path: str | Path):
        self.path = Path(path)

    def load(self) -> AgentState:
        """Return persisted state, or sensible defaults if missing/corrupt.

        A corrupt file must never wedge the loop; we fall back to defaults (which start
        the peak at 0, i.e. unconstrained until the first cycle sets it)."""
        if not self.path.exists():
            return AgentState()
        try:
            data = json.loads(self.path.read_text())
        except (json.JSONDecodeError, OSError):
            return AgentState()
        known = {f: data[f] for f in AgentState().__dict__ if f in data}
        return AgentState(**known)

    def save(self, state: AgentState) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp = tempfile.mkstemp(dir=str(self.path.parent), suffix=".tmp")
        try:
            with os.fdopen(fd, "w") as fh:
                json.dump(asdict(state), fh, indent=2)
            os.replace(tmp, self.path)  # atomic — readers never see a half-written file
        finally:
            if os.path.exists(tmp):
                os.unlink(tmp)

    # convenience policy transitions ---------------------------------------
    # Each holds _STATE_LOCK across load→replace→save so a concurrent transition can't read a stale
    # base and clobber this one on save. Prefer these over an ad-hoc save(replace(load())) elsewhere.
    def mark_halted(self) -> AgentState:
        with _STATE_LOCK:
            s = replace(self.load(), halted=True)
            self.save(s)
            return s

    def rearm(self, *, reset_peak: bool = False) -> AgentState:
        """Human re-arm: clear halt/pause so the loop can run again. ``reset_peak`` also clears
        the drawdown high-water mark; the next :func:`reconcile` re-seeds it from the live value
        (otherwise a sleeve still below the breaker line re-trips on the next cycle)."""
        with _STATE_LOCK:
            changes = {"halted": False, "paused": False}
            if reset_peak:
                changes["equity_peak"] = 0.0
            s = replace(self.load(), **changes)
            self.save(s)
            return s

    def merge_cycle(self, base: AgentState, new: AgentState) -> AgentState:
        """Persist what a cycle worked out (peak, halt trip, reconcile time) without undoing
        anything a person changed while it ran.

        A cycle loads the state, spends seconds reading the broker, then writes. Saving its whole
        copy back would restore the flags it loaded: a Pause clicked mid-cycle would be lost, and
        so would a re-arm. So the cycle's fields are applied one by one, each only if the stored
        value is still the one the cycle started from (``base``). ``paused`` and ``strategy``
        belong to the person and are never written here."""
        with _STATE_LOCK:
            cur = self.load()
            changes = {}
            for f in ("equity_peak", "halted", "last_reconciled"):
                if getattr(new, f) != getattr(base, f) and getattr(cur, f) == getattr(base, f):
                    changes[f] = getattr(new, f)
            if not changes:
                return cur
            s = replace(cur, **changes)
            self.save(s)
            return s

    def update(self, **changes) -> AgentState:
        """Apply field changes to the persisted state under the lock (load→replace→save), so a
        pause/resume/strategy change can't race a peak/halt update. Returns the new state."""
        with _STATE_LOCK:
            s = replace(self.load(), **changes)
            self.save(s)
            return s


def control_status(state: AgentState) -> str:
    """The loop's run-state for the control UI: 'halted' (breaker tripped, needs re-arm) >
    'paused' (manual stop) > 'active' (may run)."""
    if state.halted:
        return "halted"
    if state.paused:
        return "paused"
    return "active"
