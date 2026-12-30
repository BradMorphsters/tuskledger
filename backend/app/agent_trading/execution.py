"""Execution adapter — the only place an approved order becomes a real trade.

Two entry points, both designed so Claude is never the one that places a trade:

* :func:`run_live_cycle` — READ the bound sleeve, run the Analyst → freshness gate →
  guardrail gate, and QUEUE the gate-approved orders for approval. It places nothing; safe to
  run on a schedule.
* :func:`place_approved_proposal` — called by the backend (the bound Robinhood agent) *after
  the user approved a proposal in the app*. It refuses while paused/halted, places via the
  broker, records the fill, and alerts on failure. It only ever acts on a proposal the user
  has already moved to ``approved`` — there is no path from "proposed" straight to "placed".

The broker is injected. With a ``SimulatedBroker`` this whole module runs with no money and no
network (that's how the tests exercise it); a live ``RobinhoodMCPBroker`` in ``MODE_LIVE`` is a
deliberate human arm, wired at deploy time — never constructed by the app on its own.
"""
from __future__ import annotations

import json
from dataclasses import asdict, dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Optional

from . import alerts
from .brokers import BrokerError
from .guardrails import GuardrailConfig, ProposedOrder
from .lifecycle import client_order_id, find_duplicates
from .proposals import APPROVED, PlacementInFlight, ProposalStore, generate_proposals
from .sizing import SizingConfig, size_decisions
from .state import AgentState, StateStore
from .strategy import StrategyConfig
from .strategy import propose as propose_strategy


# Exception types that mean the broker round-trip MIGHT have reached the venue (the request could
# have been received and even filled while we timed out). A blind retry on one of these can
# duplicate a live order, so we reconcile against get_equity_orders instead of retrying (finding #2).
_TIMEOUT_MARKERS = ("timeout", "timed out", "read timeout", "connect timeout",
                    "deadline", "connection reset", "connection aborted")


# After a timed-out placement, only an order created this recently can be "the one we just sent".
_TIMEOUT_MATCH_WINDOW_MIN = 15.0


def _orders_since(orders: list, now: str, minutes: float = _TIMEOUT_MATCH_WINDOW_MIN) -> list:
    """The orders created within ``minutes`` of ``now``. The recent-orders feed goes back months,
    so matching a timed-out placement against all of it would pair today's lost BUY with a fill
    of the same stock from last summer and record an order that never existed. An order with no
    readable creation time is left out — "can't tell" must end as UNKNOWN, never as placed."""
    try:
        ref = datetime.fromisoformat(str(now).replace("Z", "+00:00"))
    except ValueError:
        return []
    if ref.tzinfo is None:
        ref = ref.replace(tzinfo=timezone.utc)
    out = []
    for o in orders or []:
        raw = (o or {}).get("created_at") or (o or {}).get("last_transaction_at")
        try:
            ts = datetime.fromisoformat(str(raw).replace("Z", "+00:00"))
        except (TypeError, ValueError):
            continue
        if ts.tzinfo is None:
            ts = ts.replace(tzinfo=timezone.utc)
        if abs((ref - ts).total_seconds()) <= minutes * 60.0:
            out.append(o)
    return out


def _is_timeout_class(e: BaseException) -> bool:
    """True if the failure looks like a network timeout / interrupted round-trip (vs a clean
    broker reject). Checks the exception type name and the flattened message."""
    if isinstance(e, TimeoutError):
        return True
    blob = (type(e).__name__ + " " + _format_exc(e)).lower()
    return any(m in blob for m in _TIMEOUT_MARKERS)


@dataclass
class ExecutionResult:
    ok: bool
    status: str          # placed | refused | failed
    proposal_id: str
    fill: Optional[dict] = None
    reason: str = ""


def _format_exc(e: BaseException) -> str:
    """Flatten an exception — including anyio/asyncio ExceptionGroups — into a readable string so
    the *real* sub-exception (e.g. the broker/MCP rejection) surfaces instead of a vague wrapper."""
    import builtins
    eg = getattr(builtins, "BaseExceptionGroup", None)
    parts: list[str] = []

    def walk(x):
        if eg is not None and isinstance(x, eg):
            for sub in x.exceptions:
                walk(sub)
        else:
            parts.append(f"{type(x).__name__}: {x}")

    walk(e)
    return " | ".join(parts) or f"{type(e).__name__}: {e}"


def _order_from_proposal(p) -> ProposedOrder:
    """Reconstruct the ProposedOrder from exactly what the user approved (its ``order_args``),
    so placement is a faithful replay, not a re-decision."""
    a = p.order_args or {}
    ref = float(p.est_price or 0.0)
    if "amount" in a:
        return ProposedOrder(ticker=p.ticker, side=p.side, ref_price=ref, notional=float(a["amount"]))
    qty = a.get("quantity", p.qty)
    return ProposedOrder(ticker=p.ticker, side=p.side, ref_price=ref,
                         qty=float(qty) if qty is not None else None)


def _append_log(log_path, proposal, fill) -> None:
    row = {
        "as_of": proposal.as_of, "ts": datetime.now(timezone.utc).isoformat(),
        "decision": {"ticker": proposal.ticker, "action": proposal.side,
                     "ref_price": proposal.est_price, "rationale": proposal.rationale},
        "status": "executed", "guardrail": None,
        "fill": asdict(fill), "error": "", "proposal_id": proposal.id,
    }
    p = Path(log_path)
    p.parent.mkdir(parents=True, exist_ok=True)
    with p.open("a") as fh:
        fh.write(json.dumps(row) + "\n")


def place_approved_proposal(
    proposal,
    *,
    broker,
    proposal_store: ProposalStore,
    state_store: Optional[StateStore] = None,
    log_path=None,
    alert_log: Optional[alerts.AlertLog] = None,
    now: Optional[str] = None,
    max_age_minutes: Optional[float] = 120.0,
) -> ExecutionResult:
    """Place an order the user already APPROVED. Refuses while paused/halted, refuses a proposal
    older than ``max_age_minutes`` (its price snapshot has gone stale), and alerts on failure.

    Raises ``ValueError`` if the proposal isn't in ``approved`` state — there is intentionally no
    way to place something the user hasn't approved."""
    if proposal.status != APPROVED:
        raise ValueError(f"proposal {proposal.id} is {proposal.status}, not approved — refusing to place")
    now = now or datetime.now(timezone.utc).isoformat()

    # Kill-switch parity: a manual pause or a drawdown halt blocks placement outright.
    if state_store is not None:
        st = state_store.load()
        side = (getattr(proposal, "side", "") or "").lower()
        if st.paused or (st.halted and side != "sell"):
            why = "halted (drawdown breaker — no new buys until re-armed)" if not st.paused else "paused"
            msg = f"{proposal.ticker}: not placed — loop is {why}."
            if alert_log:
                alert_log.emit(alerts.paused_skip(msg))
            return ExecutionResult(ok=False, status="refused", proposal_id=proposal.id, reason=msg)

    # Staleness window: the approval carries an approval-time price; don't place against it once
    # it's gone stale (regenerate for a fresh quote). Mirrors the stale-data gate on entry.
    if max_age_minutes is not None and proposal.created_at:
        try:
            age_min = (datetime.fromisoformat(now) - datetime.fromisoformat(proposal.created_at)).total_seconds() / 60.0
        except ValueError:
            age_min = 0.0
        if age_min > max_age_minutes:
            msg = (f"{proposal.ticker}: not placed — proposal is {age_min:.0f} min old "
                   f"(> {max_age_minutes:.0f}); regenerate for a fresh price.")
            if alert_log:
                alert_log.emit(alerts.stale_proposal(proposal.ticker, msg))
            return ExecutionResult(ok=False, status="refused", proposal_id=proposal.id, reason=msg)

    # Atomic claim (finding #1): flip approved→placing under the store lock BEFORE the multi-second
    # broker round-trip. A concurrent double-tap Approve loses the race and raises PlacementInFlight,
    # so the same live order can never be placed twice. Done after the refusal checks above so we
    # never claim a proposal we'd have refused anyway.
    try:
        proposal_store.begin_placing(proposal.id, now=now)
    except PlacementInFlight as e:
        return ExecutionResult(ok=False, status="in_flight", proposal_id=proposal.id, reason=str(e))

    # Idempotency key (finding #2): a deterministic client order id, attached to the placement (it
    # rides in the place log, not the MCP args) so a placement is traceable and a timeout can be
    # reconciled instead of blindly retried.
    # Keyed on the proposal, not just (cycle, ticker, side): one exit can be two orders (whole
    # shares at a limit + the fraction at market) and each needs its own key.
    try:
        seq = int(str(proposal.id)[:8], 16)
    except ValueError:
        seq = 0
    coid = client_order_id(proposal.cycle_id or "cycle", proposal.ticker, proposal.side, seq)

    try:
        # Faithful replay: place EXACTLY the approved order_args when the broker supports it
        # (the live broker), so the limit price/type the user approved is what's sent. The sim
        # broker fills from the reconstructed ProposedOrder.
        if hasattr(broker, "place_raw"):
            fill = broker.place_raw({**proposal.order_args, "client_order_id": coid})
        else:
            fill = broker.place_order(_order_from_proposal(proposal))
    except Exception as e:  # noqa: BLE001 — ANY placement failure (broker, network, MCP) is handled here.
        msg = _format_exc(e)
        if _is_timeout_class(e):
            # The round-trip may have reached the venue. Do NOT retry blind — check the recent-orders
            # feed for a matching order first. Found → the order is real: mark placed (needs a
            # later fill reconcile). Not found (or the read fails) → park in UNKNOWN so it can't be
            # re-placed until a human/reconcile resolves it — never silently back to 'approved'.
            matched = False
            if hasattr(broker, "recent_orders"):
                try:
                    recent = _orders_since(broker.recent_orders(), now)
                    planned = [{"symbol": proposal.ticker, "side": proposal.side}]
                    matched = 0 in find_duplicates(planned, recent)
                except Exception:  # noqa: BLE001 — a failed reconcile read is treated as "unknown"
                    matched = False
            if matched:
                proposal_store.mark_placed(proposal.id, f"unknown:{coid}", now=now, state="unknown")
                if alert_log:
                    alert_log.emit(alerts.placement_failed(
                        proposal.ticker, f"timeout, but a matching order exists — marked placed/needs-reconcile: {msg}"))
                return ExecutionResult(ok=False, status="unknown", proposal_id=proposal.id,
                                       reason=f"placement timed out but the order appears to exist; reconcile: {msg}")
            proposal_store.mark_unknown(proposal.id, reason="placement timeout — needs reconcile")
            if alert_log:
                alert_log.emit(alerts.placement_failed(proposal.ticker, f"timeout, no matching order — needs reconcile: {msg}"))
            return ExecutionResult(ok=False, status="unknown", proposal_id=proposal.id,
                                   reason=f"placement timed out; needs reconcile before retry: {msg}")
        # Clean broker/MCP reject that definitely did NOT place: roll back to approved so it can be
        # retried, and alert — same behaviour as before for the non-timeout case.
        proposal_store.abort_placing(proposal.id)
        if alert_log:
            alert_log.emit(alerts.placement_failed(proposal.ticker, msg))
        return ExecutionResult(ok=False, status="failed", proposal_id=proposal.id, reason=msg)

    # Prefer the broker's real order id as the placement reference (so the queue links to the
    # actual Robinhood order); fall back to venue:ts for the sim broker.
    placed_ref = getattr(fill, "order_id", "") or f"{fill.venue}:{fill.ts}"
    proposal_store.mark_placed(proposal.id, placed_ref, now=now, state=getattr(fill, "state", "filled"))
    if log_path:
        _append_log(log_path, proposal, fill)
    # The order was ACCEPTED by the broker. Whether it has *filled* yet is a separate question:
    # "filled"/"partially_filled" = executed; anything else = accepted-but-queued (will fill
    # shortly for a market order). Report that distinction via status so the UI can colour it.
    executed = getattr(fill, "is_filled", True)
    return ExecutionResult(
        ok=True,
        status="placed" if executed else "queued",
        proposal_id=proposal.id,
        fill=asdict(fill),
    )


def run_live_cycle(
    *,
    broker,
    domain: Optional[str],
    proposal_store: ProposalStore,
    prices: dict,
    entities_by_ticker: dict,
    strategy: Optional[StrategyConfig] = None,
    guardrails: Optional[GuardrailConfig] = None,
    sizing: Optional[SizingConfig] = None,
    order_policy=None,
    candidate_provider_factory=None,
    state_store: Optional[StateStore] = None,
    today: Optional[str] = None,
    now_epoch: Optional[float] = None,
    max_price_age_hours: float = 48.0,
    require_fresh_research: bool = True,
    alert_log: Optional[alerts.AlertLog] = None,
    wash_sale_lookup=None,
    acquired_at: Optional[dict] = None,
    edgar_cache: Optional[dict] = None,
    dilution_lookback_days: int = 21,
    finnhub_cache: Optional[dict] = None,
    earnings_blackout_days: int = 5,
) -> dict:
    """Read the bound sleeve → Analyst → freshness gate → guardrail gate → QUEUE for approval.

    Places nothing. Wrapped so any failure becomes a ``cycle_error`` alert instead of a silent
    break. ``candidate_provider_factory`` and the data dicts are injectable for tests."""
    import time as _time

    from .bridge import plan_cycle
    from .candidates import freshness_skips, holdings_from_state, make_candidate_provider

    today = today or datetime.now(timezone.utc).date().isoformat()
    now_epoch = now_epoch if now_epoch is not None else _time.time()
    factory = candidate_provider_factory or make_candidate_provider
    strat = strategy or StrategyConfig()
    grc = guardrails or GuardrailConfig()
    account_number = getattr(broker, "account_number", "agentic")

    try:
        snapshot = broker.snapshot()
        holdings = holdings_from_state(snapshot)
        candidates = factory(domain, holdings, today=today)([], today)

        # Finnhub overlays (estimate-revision tilt + earnings cache). Injected for tests, else
        # loaded for the domain. Cold cache → no-ops.
        fhcache = finnhub_cache
        if fhcache is None and domain:
            try:
                from app.services import finnhub as _fh
                fhcache = _fh.load_cache(domain)
            except Exception:  # noqa: BLE001
                fhcache = {}
        if fhcache:
            from .event_risk import apply_revision_tilt
            candidates = apply_revision_tilt(candidates, fhcache)

        skips = freshness_skips(candidates, prices, entities_by_ticker, now_epoch=now_epoch,
                                today=today, max_price_age_hours=max_price_age_hours,
                                require_fresh_research=require_fresh_research)
        fresh = [c for c in candidates if c.held or c.ticker not in skips]

        # Event-risk gate: defer NEW buys on a fresh capital-raise filing (dilution). Held names
        # are flagged, never force-sold. Cache is injected (tests) or loaded for the domain.
        ecache = edgar_cache
        if ecache is None and domain:
            try:
                from app.services import research_store as _rs
                ecache = _rs.load_edgar(domain)
            except Exception:  # noqa: BLE001 — a cold/absent cache must never break the cycle
                ecache = {}
        if ecache:
            from .event_risk import event_risk_skips
            erisk = event_risk_skips(fresh, ecache, today=today, lookback_days=dilution_lookback_days)
            if erisk:
                for _t, _r in erisk.items():
                    skips.setdefault(_t, _r)
                fresh = [c for c in fresh if c.held or c.ticker.upper() not in erisk]

        # Earnings-blackout gate (Finnhub): defer NEW buys within N days of a print.
        if fhcache:
            from .event_risk import earnings_skips
            esk = earnings_skips(fresh, fhcache, today=today, blackout_days=earnings_blackout_days)
            if esk:
                for _t, _r in esk.items():
                    skips.setdefault(_t, _r)
                fresh = [c for c in fresh if c.held or c.ticker.upper() not in esk]

        decisions = propose_strategy(fresh, strat)
        decisions = size_decisions(decisions, snapshot, sizing or SizingConfig())

        # Tax-friendly rotation (see rotation_coupling): defer a soft rank-slip sell unless it's
        # needed to fund a qualifying buy, sell the most tax-favorable names first when capital
        # must be freed, and defer wash-sale-conflicting buys. No-op on non-rotation profiles
        # (they emit no "rotate" sells). Held/deferred names surface in the skipped list.
        if getattr(strat, "couple_sells_to_buys", False):
            from .rotation_coupling import couple_rotation_sells
            _cr = couple_rotation_sells(
                decisions, snapshot, cap=grc.max_deployed_notional or 0.0,
                cash_floor_pct=grc.cash_floor_pct,
                wash_sale_lookup=wash_sale_lookup or (lambda _t, _s: False),
                acquired_at=acquired_at, today=today,
                couple=strat.couple_sells_to_buys, tax_aware=getattr(strat, "tax_aware_exit", True))
            decisions = _cr.decisions
            for _t, _r in _cr.skips().items():
                skips.setdefault(_t, _r)

        persisted = state_store.load() if state_store is not None else AgentState()
        plan = plan_cycle(account_number=account_number, snapshot=snapshot, decisions=decisions,
                          config=grc, persisted=persisted, order_policy=order_policy, as_of=today,
                          **({"wash_sale_lookup": wash_sale_lookup} if wash_sale_lookup else {}))
        if state_store is not None:
            state_store.merge_cycle(plan.prior_state, plan.state)
    except Exception as e:  # noqa: BLE001 — a broken cycle must alert, not vanish
        if alert_log:
            alert_log.emit(alerts.cycle_error(f"live cycle failed: {type(e).__name__}: {e}"))
        return {"ok": False, "error": str(e), "queued": 0, "skipped": []}

    if plan.unreliable:
        # The account read couldn't be trusted: nothing was decided and nothing was halted.
        # Leave the approval queue alone too (no supersede) — say so and try again next cycle.
        if alert_log:
            alert_log.emit(alerts.cycle_error(f"cycle skipped — {plan.halt_reason}"))
        return {"ok": False, "error": plan.halt_reason, "unreliable": True, "queued": 0, "skipped": []}

    if alert_log:
        if plan.halted:
            if "drawdown" in (plan.halt_reason or ""):
                alert_log.emit(alerts.drawdown_halt(plan.drawdown, grc.max_drawdown_pct))
            elif plan.sells_only:
                alert_log.emit(alerts.paused_skip(
                    f"{plan.halt_reason} — no new buys; {len(plan.approved)} exit(s) queued for approval"))
            else:
                alert_log.emit(alerts.paused_skip(f"cycle produced nothing — {plan.halt_reason}"))
        for o in plan.blocked:
            alert_log.emit(alerts.guardrail_block(o.decision.ticker, list(o.guardrail.reasons)))

    cycle_id, queued = generate_proposals(proposal_store, plan)
    return {
        "ok": True, "cycle_id": cycle_id, "halted": plan.halted, "halt_reason": plan.halt_reason,
        "queued": len(queued), "blocked": len(plan.blocked),
        "skipped": [{"ticker": t, "reason": r} for t, r in sorted(skips.items())],
    }
