"""Stop-loss reference prices for the rotation profile.

The other profiles stop out at a fixed drop from average cost. Turning that on for a sleeve
that is already well under cost would propose selling everything on day one — a rule change
dumping the book, not a stop doing its job. So rotation measures each position's stop from a
**reference price** kept here:

* a position the bot buys from now on is measured from what it paid (its average cost);
* any other position — everything held when the rule first runs, or one the bot has no record
  of buying — is measured from the lower of its cost and its price when first seen. The rule
  starts from where things stand; it never reaches back.

The reference is fixed once set (it is not a trailing stop). It is dropped only when our own
log shows the position was sold, so a read that comes back short can't quietly reset it — and
"measured from cost" needs a logged buy, so a lost file can only ever re-baseline at today's
price, the direction that proposes no sale.

Pure functions plus a small atomic JSON store, like state.py.
"""
from __future__ import annotations

import json
import os
import tempfile
from dataclasses import dataclass, field
from pathlib import Path
from typing import Optional

from .guardrails import AccountState

BASIS_START = "start"   # measured from where it stood when the rule first saw it
BASIS_COST = "cost"     # measured from what the bot paid


@dataclass
class StopBook:
    activated_at: Optional[str] = None
    refs: dict = field(default_factory=dict)   # TICKER -> {"price", "set_at", "basis"}

    def price_for(self, ticker: str) -> float:
        try:
            return float((self.refs.get((ticker or "").upper()) or {}).get("price") or 0.0)
        except (TypeError, ValueError):
            return 0.0


def _last_fill_ts(rows: list, ticker: str, side: str) -> str:
    """Timestamp of the latest executed ``side`` fill of ``ticker`` in the decision log ('' if none)."""
    t, s, best = ticker.upper(), side.lower(), ""
    for r in rows or []:
        f = r.get("fill") or {}
        if (str(f.get("ticker") or "").upper() != t or str(f.get("side") or "").lower() != s
                or r.get("status") != "executed"):
            continue
        try:
            if float(f.get("qty") or 0) <= 0:
                continue
        except (TypeError, ValueError):
            continue
        ts = str(f.get("ts") or r.get("ts") or "")
        if ts > best:
            best = ts
    return best


def sync(book: StopBook, snapshot: AccountState, log_rows: list, *, now: str) -> tuple[StopBook, bool]:
    """Bring the book in line with what is held. Returns ``(book, changed)``. Pure.

    Adds a reference for each held name that lacks one (or whose old one predates a logged sale —
    it was sold and bought back), and drops a reference only for a name that is no longer held
    AND that the log shows sold since. Existing references are never moved."""
    refs = {k.upper(): dict(v) for k, v in (book.refs or {}).items()}
    activated = book.activated_at
    changed = False
    held = {t.upper(): p for t, p in (snapshot.positions or {}).items() if p.qty > 0}

    for t, pos in held.items():
        cur = refs.get(t)
        if cur and not (_last_fill_ts(log_rows, t, "sell") > str(cur.get("set_at") or "")):
            continue
        price = float((snapshot.prices or {}).get(t) or 0.0)
        cost = float(pos.avg_price or 0.0)
        bought_since = bool(activated) and _last_fill_ts(log_rows, t, "buy") > str(activated)
        if bought_since and cost > 0:
            ref, basis = cost, BASIS_COST
        else:
            known = [x for x in (cost, price) if x > 0]
            if not known:
                continue
            ref, basis = min(known), BASIS_START
        refs[t] = {"price": round(ref, 4), "set_at": now, "basis": basis}
        changed = True

    for t in list(refs):
        if t not in held and _last_fill_ts(log_rows, t, "sell") > str(refs[t].get("set_at") or ""):
            del refs[t]
            changed = True

    if not activated:
        activated, changed = now, True
    return StopBook(activated_at=activated, refs=refs), changed


def add_for_logged_buys(book: StopBook, log_rows: list, log_positions: list, *, now: str
                        ) -> tuple[StopBook, bool]:
    """Give a name the bot has just bought its reference straight from the fill, instead of at
    the next cycle. Returns ``(book, changed)``. Pure; needs no account read.

    Only adds: a name gets a reference here when the rule is already running, our own log shows
    it held, its latest buy filled (a real price, not an order still waiting) after the rule
    started, and it has no reference yet (or only one from before a logged sale). The reference
    is the average cost from the log, exactly what :func:`sync` would set at the next cycle.
    Existing references are never moved and nothing is dropped."""
    if not book.activated_at:
        return book, False
    refs = {k.upper(): dict(v) for k, v in (book.refs or {}).items()}
    changed = False
    for pos in log_positions or []:
        t = str(pos.get("ticker") or "").upper()
        try:
            qty, cost = float(pos.get("qty") or 0), float(pos.get("avg_cost") or 0)
        except (TypeError, ValueError):
            continue
        if not t or qty <= 0 or cost <= 0:
            continue
        cur = refs.get(t)
        if cur and not (_last_fill_ts(log_rows, t, "sell") > str(cur.get("set_at") or "")):
            continue
        last_buy = _last_fill_ts(log_rows, t, "buy")
        if not (last_buy > str(book.activated_at)) or not _latest_buy_priced(log_rows, t):
            continue
        refs[t] = {"price": round(cost, 4), "set_at": now, "basis": BASIS_COST}
        changed = True
    return (StopBook(activated_at=book.activated_at, refs=refs), True) if changed else (book, False)


def _latest_buy_priced(rows: list, ticker: str) -> bool:
    """True when the most recent executed buy of ``ticker`` carries a real fill price. An order
    that was accepted but hasn't filled is logged at price 0 until the fill is read back."""
    t, best_ts, priced = ticker.upper(), "", False
    for r in rows or []:
        f = r.get("fill") or {}
        if (str(f.get("ticker") or "").upper() != t or str(f.get("side") or "").lower() != "buy"
                or r.get("status") != "executed"):
            continue
        try:
            if float(f.get("qty") or 0) <= 0:
                continue
            px = float(f.get("price") or 0)
        except (TypeError, ValueError):
            continue
        ts = str(f.get("ts") or r.get("ts") or "")
        if ts >= best_ts:
            best_ts, priced = ts, px > 0
    return priced


def stop_levels(book: StopBook, stop_pct: float) -> list[dict]:
    """``[{ticker, reference, stop_price, basis, set_at}]`` for display."""
    out = []
    for t, r in sorted((book.refs or {}).items()):
        ref = book.price_for(t)
        if ref > 0:
            out.append({"ticker": t, "reference": ref, "stop_price": round(ref * (1 - stop_pct), 4),
                        "basis": r.get("basis"), "set_at": r.get("set_at")})
    return out


class StopStore:
    """Atomic JSON persistence for the :class:`StopBook` (beside the policy state file)."""

    def __init__(self, path: str | Path):
        self.path = Path(path)

    def load(self) -> StopBook:
        if not self.path.exists():
            return StopBook()
        try:
            d = json.loads(self.path.read_text())
            refs = d.get("refs") if isinstance(d.get("refs"), dict) else {}
            return StopBook(activated_at=d.get("activated_at"), refs=refs)
        except (json.JSONDecodeError, OSError, AttributeError):
            return StopBook()

    def save(self, book: StopBook) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp = tempfile.mkstemp(dir=str(self.path.parent), suffix=".tmp")
        try:
            with os.fdopen(fd, "w") as fh:
                json.dump({"activated_at": book.activated_at, "refs": book.refs}, fh, indent=2)
            os.replace(tmp, self.path)
        finally:
            if os.path.exists(tmp):
                os.unlink(tmp)
