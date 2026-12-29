"""Saved answers for the planning pages. See app/services/plan_inputs.py.

The PUT is an ordinary write: read-only devices and the public demo are
refused by the read_only_gate middleware, and the pages then keep working
from the browser's own copy.
"""
from __future__ import annotations

from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import ValidationError
from sqlalchemy.orm import Session

from app.database import get_db, is_demo_session
from app.services import plan_inputs

router = APIRouter(prefix="/api/settings", tags=["settings"])


@router.get("/plan-inputs")
def get_plan_inputs(db: Session = Depends(get_db)):
    """Each section as last saved, or null. `demo` tells the page not to copy
    the browser's own answers into the demo."""
    return {**plan_inputs.load_all(db), "demo": is_demo_session(db)}


@router.put("/plan-inputs/{section}")
async def put_plan_inputs(
    section: Literal["retirement", "tax_rates", "loans", "tax_estimate", "what_if", "monthly_review"],
    request: Request,
    db: Session = Depends(get_db),
):
    """Replace one section. Unknown keys and out-of-range numbers are refused."""
    body = bytearray()
    async for chunk in request.stream():
        body += chunk
        if len(body) > plan_inputs.MAX_BYTES:
            raise HTTPException(413, "Too large")
    try:
        return plan_inputs.save(db, section, bytes(body))
    except ValidationError as exc:
        raise HTTPException(422, exc.errors(include_url=False, include_context=False, include_input=False))
