"""Whole-year tax estimate: "what will we owe, or get back, in April?"

Joins what the app already works out (realized gains from Trading Tax, profit
from each tagged business, interest and dividends it can see) with what only
the owner knows (wages and withholding from the W-2s) and hands the lot to
services/tax_estimate.py. Read-only: the answers themselves are saved through
/api/settings/plan-inputs/tax_estimate.
"""
from __future__ import annotations

import datetime
import json
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import ValidationError
from sqlalchemy.orm import Session

from app.database import get_db
from app.models import Account, Business, InvestmentTransaction, Transaction
from app.services import plan_inputs, tax_estimate
from app.services.trading_tax import is_tax_advantaged

router = APIRouter(prefix="/api/tax", tags=["tax"])

DEFAULT_STATE_RATE = 4.25      # percent; the Trading Tax page's own default
FILING_SEASON_ENDS = 4         # through April, "the tax year" is last year
WHAT_IF_FIELDS = (
    "sell_long_term_gain", "sell_short_term_gain", "pretax_contribution",
    "ira_or_hsa_deduction", "extra_income", "extra_payment",
)
# Boxes the app can fill in by itself when they are left empty.
AUTO_FIELDS = ("st_net", "lt_net", "business_profit", "interest", "ordinary_dividends")


def default_year(today: datetime.date) -> int:
    return today.year - 1 if today.month <= FILING_SEASON_ENDS else today.year


def _trading(db: Session, year: int) -> dict:
    """Realized short- and long-term nets, taxable accounts only, exactly as
    the Trading Tax page reports them."""
    from app.routers.investments import trading_tax
    from app.services.mobile_docs import call_endpoint

    summary = call_endpoint(trading_tax, db=db, year=year)["summary"]
    return {"st_net": summary["st_net"], "lt_net": summary["lt_net"]}


def _business_profit(db: Session, year: int) -> Optional[float]:
    from app.routers.business import schedule_c_summary

    businesses = db.query(Business).all()
    if not businesses:
        return None
    return round(sum(schedule_c_summary(b.id, year=year, db=db)["tentative_profit"] for b in businesses), 2)


def _bank_interest(db: Session, start: datetime.date, end: datetime.date) -> float:
    """Interest and credit-union "dividends" paid into bank accounts."""
    rows = (
        db.query(Transaction).join(Account)
        .filter(Account.type == "depository", Transaction.date >= start, Transaction.date <= end,
                Transaction.amount < 0, Transaction.is_transfer.is_(False),
                Transaction.business_id.is_(None))
        .all()
    )
    total = 0.0
    for t in rows:
        text = f"{t.name or ''} {t.merchant_name or ''}".lower()
        if "interest" in text or "dividend" in text:
            total += -t.amount
    return round(total, 2)


def _brokerage_dividends(db: Session, start: datetime.date, end: datetime.date) -> float:
    """Dividends paid in taxable investment accounts."""
    advantaged = {
        a.id for a in db.query(Account).filter(Account.type == "investment").all()
        if is_tax_advantaged(a.tax_bucket, a.subtype)
    }
    rows = (
        db.query(InvestmentTransaction)
        .filter(InvestmentTransaction.date >= start, InvestmentTransaction.date <= end)
        .all()
    )
    total = 0.0
    for r in rows:
        if r.account_id in advantaged:
            continue
        kind = f"{r.type or ''} {r.subtype or ''}".lower()
        if "dividend" in kind and "reinvest" not in (r.type or "").lower():
            total += abs(r.amount or 0.0)
    return round(total, 2)


def detect(db: Session, year: int) -> dict:
    """What the app can work out for the year. A source that fails is left
    out, so one bad table can't take the page down."""
    start, end = datetime.date(year, 1, 1), datetime.date(year, 12, 31)
    found: dict = {}
    for name, read in (
        ("trading", lambda: _trading(db, year)),
        ("business_profit", lambda: _business_profit(db, year)),
        ("interest", lambda: _bank_interest(db, start, end)),
        ("ordinary_dividends", lambda: _brokerage_dividends(db, start, end)),
    ):
        try:
            value = read()
        except Exception:      # noqa: BLE001 - see docstring
            continue
        if name == "trading":
            found.update(value)
        elif value is not None:
            found[name] = value
    return found


def build_inputs(form: dict, detected: dict, year: int, saved_state_rate: Optional[float]) -> tuple[dict, dict]:
    """(what the calculator is given, where each auto-fillable box came from)."""
    earners = form.get("earners") or []
    inputs: dict = {
        "year": year,
        "filing": form.get("filing") or "mfj",
        "wages": sum(e.get("wages") or 0 for e in earners),
        "federal_withheld": sum(e.get("federal_withheld") or 0 for e in earners),
        "state_withheld": sum(e.get("state_withheld") or 0 for e in earners),
    }
    sources: dict = {}
    for key in tax_estimate.NUMERIC_FIELDS:
        if key in inputs or key == "state_rate":
            continue
        entered = form.get(key)
        if entered is not None:
            inputs[key] = entered
            if key in AUTO_FIELDS:
                sources[key] = "entered"
        elif key in detected:
            inputs[key] = detected[key]
            sources[key] = "app"
        elif key in AUTO_FIELDS:
            sources[key] = "none"
    rate = form.get("state_rate")
    if rate is None:
        rate = saved_state_rate if saved_state_rate is not None else DEFAULT_STATE_RATE
    inputs["state_rate"] = rate / 100.0
    return inputs, sources


def _parse(text: Optional[str], what: str) -> Optional[dict]:
    if not text:
        return None
    if len(text) > plan_inputs.MAX_BYTES:
        raise HTTPException(413, "Too large")
    try:
        value = json.loads(text)
    except ValueError:
        raise HTTPException(422, f"{what} is not JSON")
    if not isinstance(value, dict):
        raise HTTPException(422, f"{what} must be an object")
    return value


@router.get("/estimate")
def get_tax_estimate(
    year: Optional[int] = Query(None, ge=2020, le=2100),
    form: Optional[str] = Query(
        None, description="The page's answers for this year, as JSON. Omit to use the saved ones."),
    what_if: Optional[str] = Query(
        None, description='Moves to try, as JSON: {"sell_long_term_gain": 5000, ...}'),
    db: Session = Depends(get_db),
):
    """The year's estimate, line by line.

    Returns:
      inputs:   every number the calculator was given
      sources:  for boxes the app can fill in, "entered" | "app" | "none"
      detected: what the app worked out, whether or not it was used
      result:   services/tax_estimate.estimate's lines, `what_if` included
      needs:    what is still missing before the figure means much
    """
    today = datetime.date.today()
    year = year or default_year(today)

    given = _parse(form, "form")
    if given is None:
        saved = plan_inputs.load(db, "tax_estimate")[0] or {}
        year_form = (saved.get("years") or {}).get(str(year)) or {}
    else:
        try:
            year_form = plan_inputs.TaxYearForm.model_validate(given).model_dump(mode="json")
        except ValidationError as exc:
            raise HTTPException(422, exc.errors(include_url=False, include_context=False, include_input=False))

    moves = _parse(what_if, "what_if") or {}
    try:
        moves = {k: float(moves[k]) for k in WHAT_IF_FIELDS if moves.get(k) not in (None, "")}
    except (TypeError, ValueError):
        raise HTTPException(422, "what_if amounts must be numbers")
    if any(abs(v) > 1e9 or v != v for v in moves.values()):
        raise HTTPException(422, "what_if amounts are out of range")

    detected = detect(db, year)
    rates = plan_inputs.load(db, "tax_rates")[0] or {}
    inputs, sources = build_inputs(year_form, detected, year, rates.get("state"))
    result = tax_estimate.estimate(inputs, moves)

    # A household with no W-2 is possible, so missing wages is a prompt on
    # the page, never an error.
    needs = []
    if not inputs["wages"]:
        needs.append("wages")
    elif not inputs["federal_withheld"]:
        needs.append("withholding")

    return {
        "year": year,
        "as_of": today.isoformat(),
        "year_complete": today.year > year,
        "inputs": inputs,
        "sources": sources,
        "detected": detected,
        "result": result,
        "needs": needs,
    }
