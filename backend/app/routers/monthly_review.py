"""Monthly Review: the month-end close on one page. See
app/services/monthly_review.py. Read-only; ticking items off and signing a
month off are saved through /api/settings/plan-inputs/monthly_review."""
from __future__ import annotations

import datetime
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy.orm import Session

from app.database import get_db
from app.services import plan_inputs
from app.services.monthly_review import compute_monthly_review, default_month

router = APIRouter(prefix="/api/review", tags=["review"])


@router.get("/month")
def monthly_review(
    month: Optional[str] = Query(
        None, pattern=r"^20\d\d-(0[1-9]|1[0-2])$",
        description="YYYY-MM. Defaults to the month that just ended."),
    db: Session = Depends(get_db),
):
    """What needs a look in the month, and how the month went."""
    today = datetime.date.today()
    year, mon = (int(month[:4]), int(month[5:])) if month else default_month(today)
    if (year, mon) > (today.year, today.month):
        raise HTTPException(422, "That month hasn't started")
    saved = plan_inputs.load(db, "monthly_review")[0]
    return compute_monthly_review(db, year, mon, today=today, saved=saved)
