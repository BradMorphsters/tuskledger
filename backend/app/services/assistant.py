"""'Ask Tusk' — a read-only, data-grounded insight assistant (the brain behind the voice UI).

Free-form questions about the owner's finances, answered by the local LLM over a snapshot that
the PYTHON side computes (net worth, spending, portfolio, top merchants, and the research read on
tracked securities). Read-only and insight-only by construction: it is wired ONLY to read
builders, never takes an action, and never invents a figure — every number comes from a Python
handler (same no-hallucination contract as the Ask panel + the research synthesis). Degrades to a
deterministic summary when the local model is off/unreachable.
"""
from __future__ import annotations

import json
import logging
from datetime import date
from typing import Optional

from app.config import settings
from app.services.llm_ollama import LLMUnavailable

from app.services import assistant_persona as persona

_log = logging.getLogger(__name__)

_SYSTEM = persona.system("""You are handed a JSON `snapshot` of PRE-COMPUTED facts (net worth,
spending, portfolio, top merchants, and a research read on the user's tracked securities, including
any alerts and congressional/insider activity). Answer the user's question using ONLY numbers,
tickers, and names present in the snapshot. If the snapshot lacks what's needed, say so plainly and
suggest which tab to open. If data_freshness shows stale prices, briefly note the figures may lag.""")

# Read-only builders this assistant may call — by construction there is NO write path here.
_INTENTS = ("net_worth_change", "spending_total", "portfolio_status", "top_merchants")


def gather_snapshot(db, *, today: Optional[date] = None) -> dict:
    """Assemble the read-only grounding snapshot from existing Python builders. Each piece is
    best-effort — a failing builder is skipped, never fatal."""
    snap: dict = {}
    from app.services import chat_prompts as cp

    def _bundle(pid: str):
        hs = cp.known_horizon_ids(pid)
        hz = sorted(hs)[0] if hs else None
        return cp.build_bundle(db, pid, hz) if hz else None

    for pid in _INTENTS:
        try:
            b = _bundle(pid)
            if b is not None:
                snap[pid] = b
        except Exception:  # noqa: BLE001
            pass

    try:  # research read on tracked securities (active domain) — reuses the synthesis bundle
        from app.services import research_store as rs, research_synthesis as rsyn
        dom = rs.get_active_domain() or (rs.list_domains() or [None])[0]
        if dom:
            b = rsyn.build_synthesis_bundle(db, dom)
            snap["research"] = {
                "domain": dom, "portfolio": b.get("portfolio"), "alerts": b.get("alerts"),
                "sector": b.get("sector"), "names_to_watch": b.get("names_to_watch"),
                "political_flow": b.get("political_flow"), "data_freshness": b.get("data_freshness"),
            }
    except Exception:  # noqa: BLE001
        pass
    return snap


def _num(b, *path, default=None):
    cur = b
    for k in path:
        if not isinstance(cur, dict):
            return default
        cur = cur.get(k)
    return cur if cur is not None else default


def _template(question: str, snap: dict) -> str:
    """Deterministic, non-AI answer for when the retrieval brain itself fails — the same plain read
    of the snapshot the briefing uses, so the fallback can't drift from the keys the bundles publish."""
    return _briefing_text(snap) + " (That's a plain read of your numbers — I couldn't work out a specific answer to that one.)"


def _user_prompt(question: str, snap: dict, history: Optional[list] = None) -> str:
    """The grounded user message: recent turns (for multi-turn follow-ups) + question + snapshot."""
    parts: list[str] = []
    if history:
        convo = "\n".join(f"{'You' if (t or {}).get('who') == 'you' else 'Tusk'}: {(t or {}).get('text', '')}"
                          for t in history[-6:] if (t or {}).get('text'))
        if convo.strip():
            parts.append("recent conversation (for context on follow-ups):\n" + convo)
    parts.append(f"Question: {question}")
    parts.append("snapshot:\n" + json.dumps(snap, indent=2, default=str))
    return "\n\n".join(parts)


def prepare(db, question: str, history: Optional[list] = None) -> tuple:
    """For the streaming endpoint: (system, user_prompt, snapshot). Snapshot built once in Python."""
    snap = gather_snapshot(db)
    return _SYSTEM, _user_prompt(question, snap, history), snap


_BRIEF_SYSTEM = persona.system("""You're greeting the owner with a short proactive read of their
finances. You're handed an already-computed plain-text read.
Rephrase it as ONE warm, natural spoken greeting of 1–3 short sentences. Keep every number and name
EXACTLY as given; invent nothing.""")


def _briefing_text(snap: dict) -> str:
    """Deterministic proactive read from the snapshot — the source of truth the LLM only rephrases."""
    bits: list[str] = []
    nw = snap.get("net_worth_change") or {}
    val = nw.get("latest_net_worth_dollars")
    if val is not None and not nw.get("no_data"):
        s = f"Net worth is about ${float(val):,.0f}"
        chg = nw.get("change_dollars")
        # `baseline_truncated` = the history doesn't reach back to the start of the window, so the
        # "change" is over a shorter span than its label says. State the level, not a misleading move.
        if chg is not None and not nw.get("baseline_truncated"):
            if abs(float(chg)) < 0.5:                 # "up $0 today" is noise
                s += f", unchanged {nw.get('horizon_label', 'recently')}"
            else:
                s += f", {'up' if float(chg) >= 0 else 'down'} ${abs(float(chg)):,.0f} {nw.get('horizon_label', 'recently')}"
        bits.append(s + ".")
    sp = snap.get("spending_total") or {}
    spv = sp.get("total_spent_dollars")
    if spv is not None and not sp.get("no_data"):
        bits.append(f"You've spent about ${float(spv):,.0f} {sp.get('horizon_label', 'lately')}.")
    res = snap.get("research") or {}
    highs = [a for a in (res.get("alerts") or []) if a.get("severity") == "high"]
    if highs:
        bits.append(f"Heads up: {highs[0].get('message')}")
    fr = res.get("data_freshness") or {}
    if fr.get("stale") or fr.get("any_stale"):
        bits.append("A few prices look stale, so some figures may lag.")
    if not bits:
        bits.append("I don't have much in your snapshot yet — connect accounts or open the Dashboard to get started.")
    return " ".join(bits)


def briefing(db) -> dict:
    """A short, proactive 'morning read' (read-only). Returns ``{source, briefing, snapshot}``.
    Deterministic text is the ground truth; the local model only rephrases it. Never raises."""
    snap = gather_snapshot(db)
    base = _briefing_text(snap)
    from app.services import grounding
    from app.services.llm_ollama import ready_client
    client = ready_client()
    if client is None:
        return {"source": "template", "briefing": base, "snapshot": snap}
    try:
        user = ("Today's read (already computed — rephrase as a warm 1–3 sentence spoken greeting, "
                "keep every number EXACTLY, add no new figures):\n" + base)
        text = (client.complete(_BRIEF_SYSTEM, user) or "").strip()
    except LLMUnavailable:
        return {"source": "template", "briefing": base, "snapshot": snap}
    except Exception:  # noqa: BLE001 — never fail the greeting, but don't hide a real bug either
        _log.exception("briefing rephrase failed")
        return {"source": "template", "briefing": base, "snapshot": snap, "withheld": "error"}
    # This text is read aloud, where a wrong number leaves no receipt. It goes out only if it is a
    # faithful rephrase of `base`: same figures, same directions, nothing dropped.
    ok, why = grounding.check(text, [], source=base) if text else (False, "empty")
    if not ok:
        _log.info("briefing rephrase withheld (%s); using the computed wording", why)
        return {"source": "template", "briefing": base, "snapshot": snap, "withheld": why}
    return {"source": "ollama", "briefing": text, "snapshot": snap}


def answer(db, question: str, history: Optional[list] = None) -> dict:
    """Answer a free-form question via the retrieve-then-narrate brain (assistant_retrieval): route
    the question to a deterministic query, answer from the retrieved rows, and only let the model
    narrate when every figure it states is grounded (else refuse). Returns
    ``{source, answer, intent, window, rows, found, grounded}``. Never raises on a data/LLM gap."""
    from app.services import assistant_retrieval as ret
    try:
        return ret.answer(db, question, history)
    except Exception:  # noqa: BLE001 — last-resort: a data gap must never 500
        snap = gather_snapshot(db)
        return {"source": "template", "answer": _template(question, snap), "snapshot": snap,
                "rows": [], "found": False, "grounded": True}
