"""What If: the household's loans, goals, cash and investments on one timeline.

Reads today's balances and the last year's averages, then hands them to
services/household_plan.py. Read-only: the page's levers and assumptions are
saved through /api/settings/plan-inputs/what_if.
"""
from __future__ import annotations

import datetime
import json
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import ValidationError
from sqlalchemy.orm import Session

from app.database import get_db
from app.models import Account, ManualAsset, Transaction
from app.services import household_plan, plan_inputs
from app.services.transaction_view import expand

router = APIRouter(prefix="/api/plan", tags=["plan"])

AVERAGE_DAYS = 365
MIN_AVERAGE_DAYS = 30
DAYS_PER_MONTH = 30.4375
# Payments on these are recorded as transfers, so they aren't in spending.
REVOLVING = ("home equity", "heloc", "line of credit")
# A deposit this many times the usual one is a bonus or other windfall: real
# income, but not pay to plan every month around.
ONE_OFF_MULTIPLE = 3.0
ONE_OFF_MIN_DEPOSITS = 6
# Two deposits within this share of each other are the same paycheck.
SAME_PAY_TOLERANCE = 0.2
PERCENT_FIELDS = ("investment_return", "cash_yield", "income_growth", "inflation", "home_growth")


def _averages(db: Session, today: datetime.date) -> dict:
    """Monthly take-home pay and spending over the last year, or over as much
    history as there is."""
    since = today - datetime.timedelta(days=AVERAGE_DAYS)
    rows = (
        db.query(Transaction)
        .filter(Transaction.date > since, Transaction.date <= today, Transaction.is_transfer.is_(False))
        .all()
    )
    if not rows:
        return {"income": 0.0, "spending": 0.0, "days": 0, "one_off_income": []}
    days = max(MIN_AVERAGE_DAYS, min(AVERAGE_DAYS, (today - min(t.date for t in rows)).days + 1))
    depository = {a.id for a in db.query(Account).filter(Account.type == "depository").all()}
    deposits = [
        t for t in rows
        if t.amount < 0 and not t.is_refund and t.account_id in depository
        and (t.custom_category or t.category) == "Income"
    ]
    one_off = _one_off_deposits(deposits)
    income = sum(-t.amount for t in deposits if t not in one_off)
    spending = sum(line.amount for line in expand(rows) if line.amount > 0 or line.is_refund)
    per_month = DAYS_PER_MONTH / days
    return {
        "income": round(income * per_month, 2), "spending": round(max(0.0, spending) * per_month, 2), "days": days,
        "one_off_income": [
            {"date": t.date.isoformat(), "amount": round(-t.amount, 2), "name": t.merchant_name or t.name}
            for t in sorted(one_off, key=lambda t: t.date)
        ],
    }


def _one_off_deposits(deposits: list) -> list:
    """Income deposits that happened once and dwarf regular pay: a bonus, a
    windfall. They are left out of normal monthly pay, and the page says so.

    A deposit counts only if nothing else in the window is near its size (a
    paycheck repeats) and it is several times the largest amount that does
    repeat. Small odd deposits beside a big paycheck are not what this is for.
    Needs enough deposits to know what regular is."""
    if len(deposits) < ONE_OFF_MIN_DEPOSITS:
        return []
    amounts = [-t.amount for t in deposits]

    def repeats(amount: float) -> bool:
        return sum(1 for other in amounts if abs(other - amount) <= amount * SAME_PAY_TOLERANCE) > 1

    regular = [a for a in amounts if repeats(a)]
    if not regular:
        return []
    return [t for t in deposits if not repeats(-t.amount) and -t.amount > max(regular) * ONE_OFF_MULTIPLE]


def _balances(db: Session) -> dict:
    """Today's balance sheet outside the planned loans, as Net Worth counts it."""
    cash = investments = cards = 0.0
    for a in db.query(Account).filter(Account.status != "closed").all():
        balance = a.current_balance or 0.0
        if a.type == "depository":
            cash += balance
        elif a.type == "investment":
            investments += balance
        elif a.type == "credit" or (a.type == "loan" and a.subtype == "credit card"):
            cards += balance
    other_assets = sum(
        m.current_value or 0.0 for m in db.query(ManualAsset).all() if (m.side or "asset") != "liability"
    )
    return {"cash": cash, "investments": investments, "cards": cards, "other_assets": other_assets}


def _debts(db: Session) -> tuple[list[dict], list[dict], float]:
    """(loans with terms, loans without, monthly payments already inside spending)."""
    from app.routers.loans import collect_debts, list_loans

    saved = plan_inputs.load(db, "loans")[0] or {}
    loans = list_loans(db)["loans"]
    overrides = plan_inputs.summary_overrides(saved.get("overrides") or {}, loans)
    debts, excluded = collect_debts(db, overrides)
    balance_of = {loan["id"]: loan.get("balance") or 0.0 for loan in loans}
    out, in_spending = [], 0.0
    for d in debts:
        for i, piece in enumerate(d["pieces"]):
            if float(piece.get("balance") or 0) <= 0.01:
                continue
            out.append({
                "id": d["id"] if len(d["pieces"]) == 1 else f"{d['id']}#{i}",
                "loan_id": d["id"],
                "name": d["name"] if len(d["pieces"]) == 1 else f"{d['name']} ({piece.get('label') or i + 1})",
                "kind": d.get("kind"),
                "balance": float(piece["balance"]), "rate": float(piece.get("rate") or 0),
                "payment": float(piece.get("payment") or 0),
            })
            if (d.get("kind") or "").lower() not in REVOLVING:
                in_spending += float(piece.get("payment") or 0)
    without_terms = [{**e, "balance": balance_of.get(e["id"], 0.0)} for e in excluded]
    return out, without_terms, in_spending


def _goals(db: Session) -> list[dict]:
    from app.routers.goals import list_goals

    return [
        {"id": g.id, "name": g.name, "target_amount": g.target_amount, "current_amount": g.current_amount,
         "remaining": max(0.0, g.target_amount - g.current_amount),
         "target_date": g.target_date.isoformat() if g.target_date else None}
        for g in list_goals(db)
    ]


def gather(db: Session, today: datetime.date) -> dict:
    """Everything the simulator starts from, with where each figure came from."""
    balances = _balances(db)
    debts, without_terms, payments_in_spending = _debts(db)
    averages = _averages(db, today)
    retirement = plan_inputs.load(db, "retirement")[0] or {}
    contribution = retirement.get("annual_contribution")
    contribution = float(contribution) / 12.0 if isinstance(contribution, (int, float)) else 0.0
    return {
        "cash": round(balances["cash"], 2),
        "investments": round(balances["investments"], 2),
        "other_assets": round(balances["other_assets"], 2),
        # Cards and loans without terms stay where they are.
        "other_debts": round(balances["cards"] + sum(e["balance"] for e in without_terms), 2),
        "credit_cards": round(balances["cards"], 2),
        "debts": debts,
        "loans_without_terms": without_terms,
        "goals": _goals(db),
        "average_income": averages["income"],
        "average_spending": averages["spending"],
        "average_days": averages["days"],
        "one_off_income": averages["one_off_income"],
        "loan_payments_in_spending": round(payments_in_spending, 2),
        "spending_besides_loans": round(max(0.0, averages["spending"] - payments_in_spending), 2),
        "contributions": round(contribution, 2),
        "retirement": {
            "current_age": retirement.get("current_age") if isinstance(retirement.get("current_age"), int) else None,
            "retirement_age": (retirement.get("retirement_age")
                               if isinstance(retirement.get("retirement_age"), int) else None),
        },
    }


@router.get("/what-if")
def what_if(
    inputs: Optional[str] = Query(
        None, description="The page's levers and assumptions, as JSON. Omit to use the saved ones."),
    db: Session = Depends(get_db),
):
    """The household's next years as things stand, and with the page's changes.

    Returns:
      start:       today's balances, loans, goals and monthly averages
      assumptions: what was used, the app's figures filled in
      baseline:    services/household_plan.simulate with no changes
      scenario:    the same with the levers, or null when there are none
      diff:        what moved between the two
    """
    today = datetime.date.today()
    if inputs:
        if len(inputs) > plan_inputs.MAX_BYTES:
            raise HTTPException(413, "Too large")
        try:
            given = plan_inputs.WhatIfInputs.model_validate_json(inputs)
        except ValidationError as exc:
            raise HTTPException(422, exc.errors(include_url=False, include_context=False, include_input=False))
    else:
        given = plan_inputs.WhatIfInputs.model_validate(plan_inputs.load(db, "what_if")[0] or {})
    levers = given.levers.model_dump(mode="json")
    typed = given.assumptions.model_dump(mode="json")

    start = gather(db, today)
    pick = lambda key, fallback: typed[key] if typed.get(key) is not None else fallback   # noqa: E731
    flows = {
        "income": pick("monthly_income", start["average_income"]),
        "spending": pick("monthly_spending", start["spending_besides_loans"]),
        "contributions": pick("monthly_contributions", start["contributions"]),
    }
    assumptions = {
        **{k: typed[k] / 100.0 for k in PERCENT_FIELDS},
        "cash_floor": typed["cash_floor"],
    }
    months = typed["horizon_years"] * 12
    result = household_plan.compare(start, flows, assumptions, levers, months, today)

    ages = start["retirement"]
    months_to_retirement = None
    if ages["current_age"] is not None and ages["retirement_age"] is not None:
        months_to_retirement = max(0, (ages["retirement_age"] - ages["current_age"]) * 12)
    at_retirement = None
    if months_to_retirement is not None and 0 < months_to_retirement <= months:
        at_retirement = {
            "age": ages["retirement_age"],
            "date": result["baseline"]["series"][months_to_retirement]["date"],
            "baseline_investments": result["baseline"]["series"][months_to_retirement]["investments"],
            "scenario_investments": (result["scenario"]["series"][months_to_retirement]["investments"]
                                     if result["scenario"] else None),
        }

    return {
        "as_of": today.isoformat(),
        "start": start,
        "flows": flows,
        "assumptions": {**typed, "months": months},
        "levers": levers,
        "at_retirement": at_retirement,
        **result,
    }
