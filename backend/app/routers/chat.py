"""
In-app "Ask" panel — curated, pre-built questions answered by a local
LLM with pre-computed numbers.

Two endpoints:

    GET  /api/chat/prompts                    → catalog the UI renders as chips
    POST /api/chat/answer                     → run a chosen prompt + horizon
    POST /api/chat/answer?stream=true         → SAME, but Server-Sent Events
                                                  so the frontend can show
                                                  tokens as they arrive

This is a curated companion to the Ollama AI Insights card on the
Dashboard. The Insights card writes one paragraph per day from a fixed
spending bundle; this panel lets the user ask one of N specific
questions on demand and pick a time horizon.

Design contract: the model NEVER chooses the data. Every dollar figure
in the response was computed by a Python handler in
`services/chat_prompts.py`. The model only writes prose around the
JSON it was handed. This is what keeps an 8B local model from being a
liability in a finance app.

Streaming protocol (when ?stream=true):
  Server-Sent Events, each line `data: <json>\\n\\n`. Frames:
    {"meta": {source, model, generated_at, bundle}}   — first frame
    {"delta": "<chunk>"}                               — N times
    {"done": true}                                     — final frame
    {"error": "..."}                                   — on failure
  Demo mode and LLM-disabled mode also stream, but emit the entire
  text in a single `delta` frame so the frontend code path is uniform.

Non-streaming response shapes (default):
  200 {answer, source: "ollama", model, generated_at, bundle}
  200 {answer: null, source: "disabled"|"demo", ...} — LLM_ENABLED=false, or demo mode
  503                                               — Ollama unreachable

Demo mode answers like "disabled" (the panel words the bundle itself), so
it works without Ollama and the numbers match the rest of the demo.
"""
from __future__ import annotations

import json
import logging
from datetime import datetime
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from app.config import settings
from app.database import _is_demo_request, get_db
from app.services.chat_prompts import (
    CHAT_SYSTEM_PROMPT,
    build_bundle,
    build_user_prompt,
    get_catalog,
    known_horizon_ids,
    known_prompt_ids,
)
from app.services import grounding, llm_ollama
from app.services.llm_ollama import LLMUnavailable
from app.utils import utcnow


_log = logging.getLogger(__name__)

router = APIRouter(prefix="/api/chat", tags=["chat"])


def _sse(payload: dict) -> str:
    """Serialize one SSE frame. Single source of truth for the wire format
    so the frontend parser only needs to handle one shape."""
    return f"data: {json.dumps(payload)}\n\n"


# ─── Request / response shapes ─────────────────────────────────────────

class AnswerRequest(BaseModel):
    """Input for POST /api/chat/answer.

    `extra="forbid"` matches the security pattern we use elsewhere —
    if a future client sends a typo'd field we'd rather fail loudly
    than silently ignore it. Both fields validated below in the
    handler against the registry.
    """
    prompt_id: str = Field(..., min_length=1, max_length=64)
    horizon: str = Field(..., min_length=1, max_length=16)

    model_config = {"extra": "forbid"}


# ─── GET /prompts ──────────────────────────────────────────────────────

@router.get("/prompts")
def list_prompts():
    """Catalog the Ask panel renders as chips.

    Static enough that it could be a constant on the frontend, but
    keeping it server-side means new prompts ship without a frontend
    bump. Cheap call (no DB), no auth-sensitive data.
    """
    return {"prompts": get_catalog()}


# ─── POST /answer ──────────────────────────────────────────────────────

@router.post("/answer")
def get_answer(
    body: AnswerRequest,
    request: Request,
    db: Session = Depends(get_db),
    stream: bool = Query(default=False, description="When true, return Server-Sent Events instead of a single JSON body. The frontend Ask panel uses this to render tokens as they arrive — same wall-clock time, ~10x better perceived latency."),
):
    """Run one curated prompt at one horizon and return the LLM answer.

    Two response modes via the `stream` query param:
      - stream=false (default): single JSON body, same shape as before.
      - stream=true: Server-Sent Events — first frame is `meta` with
        the source/bundle/etc., then N `delta` frames with prose
        chunks, then `done`. Demo and disabled modes still stream so
        the frontend code path is uniform; they just emit the whole
        text in one delta frame.

    Order of operations is shared between modes:
      1. Validate prompt_id + horizon against the registry.
      2. Build the structured bundle from the DB (the no-hallucination
         invariant lives here — every dollar in the response comes
         from this).
      3. Demo mode or LLM disabled → return the bundle alone so the
         frontend templated fallback can render the raw numbers.
      4. Ollama pre-flight (fast 503 instead of 60s hang on first
         request).
      5. Call the model. Streaming or block depending on the mode.
    """
    # Step 1: validate the request against the registry.
    if body.prompt_id not in known_prompt_ids():
        raise HTTPException(
            status_code=404,
            detail=f"Unknown prompt_id: {body.prompt_id!r}",
        )
    valid_horizons = known_horizon_ids(body.prompt_id)
    if body.horizon not in valid_horizons:
        raise HTTPException(
            status_code=400,
            detail=(
                f"Invalid horizon {body.horizon!r} for prompt "
                f"{body.prompt_id!r}. Allowed: {sorted(valid_horizons)}"
            ),
        )

    now_iso = utcnow().isoformat() + "Z"
    is_demo = _is_demo_request(request)

    # Step 2: build the JSON bundle (this is the part with the actual
    # numbers — every dollar figure in the response originates here).
    bundle = build_bundle(db, body.prompt_id, body.horizon)

    # Step 3: demo mode, or LLM disabled → return bundle without prose. The frontend
    # falls back to a templated one-liner derived from `bundle` so the
    # user still sees the number even without Ollama installed.
    if is_demo or not settings.LLM_ENABLED:
        meta = {
            "source": "demo" if is_demo else "disabled", "model": None,
            "generated_at": now_iso, "bundle": bundle,
        }
        if stream:
            # Stream the meta + an empty delta + done. Frontend treats
            # missing answer as "use templated fallback derived from
            # bundle" — same behavior as the non-streaming path.
            def _gen():
                yield _sse({"meta": meta})
                yield _sse({"done": True})
            return StreamingResponse(_gen(), media_type="text/event-stream")
        return {"answer": None, **meta}

    # Step 4: is the local model able to answer right now? Ollama being
    # asleep, not started, or missing the model is an ordinary state for an
    # optional local daemon, so it gets the same computed one-liner as "LLM
    # disabled" rather than an error page.
    def _computed(reason: str):
        meta = {"source": "fallback", "reason": reason, "model": None,
                "generated_at": now_iso, "bundle": bundle}
        if stream:
            def _gen():
                yield _sse({"meta": meta})
                yield _sse({"done": True})
            return StreamingResponse(_gen(), media_type="text/event-stream")
        return {"answer": None, **meta}

    client = llm_ollama.ready_client()
    if client is None:
        return _computed("model_unavailable")

    user_prompt = build_user_prompt(body.prompt_id, body.horizon, bundle)

    # Step 5: write, CHECK, then show. The model's text is generated in full
    # and every figure in it is compared with the bundle before a single word
    # is sent; raw tokens are never streamed, because a wrong number that has
    # already been rendered can't be taken back. If the check fails the panel
    # shows the computed one-liner instead.
    try:
        text = (client.complete(CHAT_SYSTEM_PROMPT, user_prompt) or "").strip()
    except LLMUnavailable:
        return _computed("model_unavailable")
    ok, why = grounding.check(text, grounding.all_numbers(bundle)) if text else (False, "empty")
    if not ok:
        _log.info("chat answer for %s withheld (ungrounded: %s)", body.prompt_id, why)
        return _computed("unverified")

    meta = {
        "source": "ollama", "model": settings.LLM_MODEL,
        "generated_at": now_iso, "bundle": bundle,
    }
    if stream:
        def event_stream():
            yield _sse({"meta": meta})
            words = text.split(" ")
            for i in range(0, len(words), 3):
                yield _sse({"delta": (" " if i else "") + " ".join(words[i:i + 3])})
            yield _sse({"done": True})
        return StreamingResponse(event_stream(), media_type="text/event-stream")
    return {"answer": text, **meta}
