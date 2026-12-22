"""Read-only documents for the phone's secondary screens (GET /api/mobile/docs).

The phone mirrors accounts, transactions and holdings as rows and can do its
own arithmetic on those. Everything here is different: recurring detection,
the cash-flow forecast, loan schedules, pay calendars, the retirement
simulation and the wash-sale rules all live on the laptop. Each `build_<key>`
calls the SAME function the web page calls and trims the answer to what a
phone screen shows, so the two can't disagree about a number.

Rules for this module:
  * Read only. No builder writes, commits or touches the network.
  * One builder failing never affects the others (see build_docs).
  * Shapes are mirrored by mobile/src/docs/types.ts. Adding a field is fine;
    removing or changing one means bumping DOCS_VERSION (whole response) or
    that document's entry in VERSIONS.
  * The retirement form, tax rates and loan what-ifs come from the answers
    saved by their web pages (services/plan_inputs.py). Until a page has
    saved any, its document uses the page's defaults and says so.
"""
from __future__ import annotations

import calendar
import datetime
import inspect
import json
import logging
import math
import re
import time
from typing import Any, Callable, Iterable, Optional

from fastapi import HTTPException
from pydantic.fields import FieldInfo
from sqlalchemy.orm import Session, joinedload

from app.models import (
    Account,
    CreditCardDetail,
    Holding,
    MortgageDetail,
    NetWorthSnapshot,
    Transaction,
)

log = logging.getLogger(__name__)

DOCS_VERSION = 1

FORECAST_DAYS = 60
PAYDAY_DAYS = 90
HISTORY_DAYS = 90
MAX_RECURRING = 100
MAX_ALERTS = 30
MAX_ROWS = 10
# "What if I paid this much more a month", worked out here so the phone can
# show it offline.
EXTRA_PAYMENTS = (100, 250, 500)
# amortization.py and debt_plan.py both stop simulating here.
MAX_LOAN_MONTHS = 600


# ─── Helpers ─────────────────────────────────────────────────────────────

def call_endpoint(endpoint: Callable, **given) -> Any:
    """Call a FastAPI route function directly, the way HTTP would.

    Called as plain Python, an omitted `x: int = Query(5)` arrives as a Query
    object rather than 5. This fills in every parameter's real default.
    """
    args = {}
    for name, param in inspect.signature(endpoint).parameters.items():
        if name in given:
            args[name] = given.pop(name)
        elif isinstance(param.default, FieldInfo):
            if param.default.is_required():
                raise TypeError(f"{endpoint.__name__} needs {name}")
            args[name] = param.default.get_default(call_default_factory=True)
        else:
            raise TypeError(f"{endpoint.__name__} needs {name}")
    if given:
        raise TypeError(f"{endpoint.__name__} has no {', '.join(given)}")
    return endpoint(**args)


def pick(row: dict, *keys: str) -> dict:
    return {k: row.get(k) for k in keys}


def to_json(value: Any) -> Any:
    """Plain JSON types only. NaN and infinity become None: one of them would
    otherwise fail the whole response, not just its own document."""
    if value is None or isinstance(value, (bool, int, str)):
        return value
    if isinstance(value, float):
        return value if math.isfinite(value) else None
    if isinstance(value, (datetime.date, datetime.datetime)):
        return value.isoformat()
    if isinstance(value, dict):
        return {str(k): to_json(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [to_json(v) for v in value]
    raise TypeError(f"not JSON: {type(value).__name__}")


def _account_name(a: Account) -> str:
    return a.custom_name or a.name


def _open_accounts(db: Session) -> list[Account]:
    return [a for a in db.query(Account).order_by(Account.id).all() if a.status != "closed"]


def _yearly(start: datetime.date, balance: float, rows: list[dict], key: str) -> list[dict]:
    """Today, then every twelfth month, then the final month."""
    points = [{"date": start.isoformat(), "balance": round(balance, 2)}]
    for i, row in enumerate(rows, start=1):
        if i % 12 == 0 or i == len(rows):
            points.append({"date": row["date"], "balance": row[key]})
    return points


# ─── Recurring ───────────────────────────────────────────────────────────

def _price_change(stream, history: list) -> Optional[dict]:
    """Old amount, new amount, and the first charge at the new one.

    The detector reports the old amount for changes it can see within a steady
    stream. After a bigger jump (25% or more) it follows only the charges since
    the change, so there the old amount comes from the merchant's full
    `history`, if the charges before the change were themselves steady.
    """
    from app.services.recurring import OUTFLOW_TOLERANCE, RATE_CHANGE_MIN_RUN, RATE_RUN_TOLERANCE

    if stream.is_income:
        return None
    last = history[-1].amount
    run = 0
    for t in reversed(history):
        if abs(t.amount - last) > RATE_RUN_TOLERANCE * last:
            break
        run += 1
    old = stream.previous_amount
    if old is None:
        before = sorted(t.amount for t in history[:-run][-6:])
        if len(stream.txns) == len(history) or run < RATE_CHANGE_MIN_RUN or len(before) < 2:
            return None
        old = before[len(before) // 2]
        if abs(last - old) < OUTFLOW_TOLERANCE * min(last, old) or any(
                abs(a - old) >= OUTFLOW_TOLERANCE * old for a in before):
            return None
    return {
        "old_amount": round(old, 2),
        "new_amount": round(stream.median_amount, 2),
        "since": history[-run].date.isoformat(),
    }


def build_recurring(db: Session, today: datetime.date) -> dict:
    from app.routers.analytics import detect_recurring
    from app.services.merchant_normalizer import normalize
    from app.services.recurring import detect_streams

    web = detect_recurring(db=db)

    # The web response leaves out what the detector knows about price changes
    # and cadence, so run it again over the same rows and join by merchant.
    def key(t) -> str:
        raw = (t.merchant_name or t.name or "Unknown").strip()
        return normalize(raw) or raw

    txns = (
        db.query(Transaction)
        .filter(
            Transaction.date >= today - datetime.timedelta(days=365),
            Transaction.is_transfer.is_(False),
        )
        .order_by(Transaction.date)
        .all()
    )
    streams = {s.merchant: s for s in detect_streams(txns, merchant_key=key)}
    history: dict[str, list] = {}
    for t in txns:
        history.setdefault(key(t), []).append(t)

    items = []
    for r in web["recurring"]:
        s = streams.get(r["merchant"])
        # Same rule the forecast uses to stop projecting a stream.
        cycle = max(s.median_interval, 1) if s else 30
        silent = (today - datetime.date.fromisoformat(r["last_date"])).days
        stale = not r["is_seasonal"] and silent > 2 * cycle + 7
        items.append({
            "merchant": r["merchant"],
            "category": r["category"],
            "kind": r["kind"],
            "is_income": r["is_income"],
            "cadence": r["frequency"],
            "amount": r["avg_amount"],
            "latest_amount": r["latest_amount"],
            "monthly_cost": round(r["annual_cost"] / 12, 2),
            "annual_cost": r["annual_cost"],
            "last_date": r["last_date"],
            "next_date": None if stale else r["next_expected"],
            "status": "stale" if stale else "active",
            "is_overdue": r["is_overdue"],
            "is_unusual": r["is_anomalous"],
            "is_seasonal": r["is_seasonal"],
            "occurrences": r["occurrences"],
            "price_change": _price_change(s, history[s.merchant]) if s else None,
        })
    stale_out = [i for i in items if i["status"] == "stale" and not i["is_income"]]
    return {
        "items": items[:MAX_RECURRING],
        "totals": {
            "monthly_cost": web["total_monthly_cost"],
            "annual_cost": web["total_annual_cost"],
            "monthly_income": web["total_monthly_income"],
            "subscriptions_annual_cost": web["subscription_annual_cost"],
            # Part of monthly_cost, as on the web, though these look stopped.
            "stale_monthly_cost": round(sum(i["annual_cost"] for i in stale_out) / 12, 2),
        },
        "counts": {
            "total": web["count"],
            "outflow": web["outflow_count"],
            "income": web["income_count"],
            "overdue": web["overdue_count"],
            "stale": len(stale_out),
            "price_changes": sum(1 for i in items if i["price_change"]),
        },
    }


# ─── Cash flow ───────────────────────────────────────────────────────────

def _end_of_next_month(today: datetime.date) -> datetime.date:
    year, month = (today.year + 1, 1) if today.month == 12 else (today.year, today.month + 1)
    return datetime.date(year, month, calendar.monthrange(year, month)[1])


def build_cashflow(db: Session, today: datetime.date) -> dict:
    from app.routers.analytics import cash_flow_forecast, cashflow_calendar

    f = call_endpoint(cash_flow_forecast, days=FORECAST_DAYS, db=db)
    end = _end_of_next_month(today)
    cal = call_endpoint(cashflow_calendar, days=(end - today).days, db=db)

    by_day: dict[str, list[dict]] = {}
    for e in cal["events"]:
        by_day.setdefault(e["date"], []).append(e)
    days, running = [], cal["starting_cash"]
    for day in sorted(by_day):
        inflow = sum(e["amount"] for e in by_day[day] if e["type"] == "income")
        outflow = sum(e["amount"] for e in by_day[day] if e["type"] == "expense")
        running += inflow - outflow
        days.append({
            "date": day,
            "inflow": round(inflow, 2),
            "outflow": round(outflow, 2),
            "net": round(inflow - outflow, 2),
            "balance": round(running, 2),
            "events": [
                {
                    "label": e["merchant"],
                    "amount": e["amount"],
                    "direction": "in" if e["type"] == "income" else "out",
                    "confidence": e["confidence"],
                }
                for e in by_day[day]
            ],
        })

    total_in = sum(p["projected_inflow"] for p in f["series"])
    total_out = sum(p["projected_outflow"] for p in f["series"])
    return {
        "forecast": {
            "days": f["horizon_days"],
            "starting_cash": f["starting_cash"],
            "ending_balance": f["series"][-1]["balance"],
            "total_in": round(total_in, 2),
            "total_out": round(total_out, 2),
            "net": round(total_in - total_out, 2),
            "everyday_spend_per_day": f["variable_spend_per_day"],
            "everyday_spend_basis": f["baseline_meta"]["label"],
            # None when the balance never drops below today's.
            "low_point": pick(f["low_point"], "date", "balance", "delta") if f["low_point"] else None,
            "series": [
                {
                    "date": p["date"],
                    "balance": p["balance"],
                    "inflow": p["projected_inflow"],
                    "outflow": p["projected_outflow"],
                }
                for p in f["series"]
            ],
            "events": [
                {
                    "date": e["date"],
                    "label": e["source"],
                    "amount": e["amount"],
                    "direction": "in" if e["kind"] == "inflow" else "out",
                    "category": e["category"],
                }
                for e in f["upcoming_events"]
            ],
        },
        "calendar": {
            "from": today.isoformat(),
            "to": end.isoformat(),
            "starting_cash": cal["starting_cash"],
            "expected_in": cal["summary"]["total_expected_income"],
            "expected_out": cal["summary"]["total_expected_expenses"],
            "net": cal["summary"]["net"],
            "days": days,
        },
    }


# ─── Loans ───────────────────────────────────────────────────────────────

def _loan(db: Session, row: dict, today: datetime.date, override: dict) -> dict:
    from app.routers.loans import amortization
    from app.services.plan_inputs import has_stored_terms

    # What the page's detail panel sends: zero counts as not filled in.
    rate, payment = (None, None) if has_stored_terms(row) else (
        override.get("rate") or None, override.get("payment") or None)

    out = {
        "id": row["id"],
        "account_id": int(row["id"].split("-")[1]) if row["source"] == "account" else None,
        "name": row["name"],
        "kind": row["subtype"],
        "balance": round(row["balance"], 2),
        "credit_balance": row["credit_balance"],
        "rate": row["interest_rate"],
        "payment": row["monthly_payment"],
        "escrow_monthly": row.get("escrow_monthly"),
        "months_remaining": None,
        "payoff_date": None,
        "interest_remaining": None,
        "never_pays_off": False,
        "terms_missing": True,
        "origination_date": row["origination_date"],
        "maturity_date": row["maturity_date"],
        "ytd_principal_paid": None,
        "ytd_interest_paid": None,
        "pieces": [],
        "curve": [],
    }
    try:
        a = call_endpoint(amortization, loan_id=row["id"], extra_principal=0.0,
                          rate_override=rate, payment_override=payment, db=db)
    except HTTPException:
        return out  # no rate or payment on file; the web asks for them too
    loan, schedule, summary = a["loan"], a["schedule"], a["summary"]
    never = bool(schedule) and schedule[-1]["ending_balance"] > 0.01
    if rate or payment:
        out.update(rate=loan["rate"], payment=loan["payment"])
    out.update(
        terms_missing=False,
        never_pays_off=never,
        ytd_principal_paid=loan.get("ytd_principal_paid"),
        ytd_interest_paid=loan.get("ytd_interest_paid"),
        pieces=[pick(t, "label", "balance", "rate", "payment") for t in loan.get("tranches") or []],
        curve=_yearly(today, row["balance"], schedule, "ending_balance") if schedule else [],
    )
    if not never:
        out.update(
            months_remaining=summary["months"],
            payoff_date=summary["payoff_date"],
            interest_remaining=summary["total_interest"],
        )
    return out


def _never(months: int) -> bool:
    """The simulation gave up: the last date in it is a cut-off, not a payoff."""
    return months >= MAX_LOAN_MONTHS


def _step(step: dict) -> dict:
    return {**step, "months": None, "date": None} if _never(step["months"]) else step


def _plan(plan: dict, series: list[dict], current: dict, today: datetime.date) -> dict:
    """One payoff plan, with what it saves against `current`."""
    never = _never(plan["months"])
    comparable = not never and not _never(current["months"])
    owed = sum(p["balance"] for p in plan["layers"])
    return {
        "months": None if never else plan["months"],
        "debt_free_date": None if never else plan["debt_free_date"],
        "total_interest": None if never else plan["total_interest"],
        "interest_saved": round(current["total_interest"] - plan["total_interest"], 2) if comparable else None,
        "months_saved": current["months"] - plan["months"] if comparable else None,
        "payoff_order": [_step(p) for p in plan["payoff_order"]],
        "extra_goes_to": [
            {**pick(p, "name", "rate", "from_date"), "to_date": None if _never(p["to_month"]) else p["to_date"]}
            for p in plan["extra_phases"]
        ],
        "curve": _yearly(today, owed, series, "balance") if owed else [],
    }


def build_loans(db: Session, today: datetime.date) -> dict:
    from app.routers.analytics import debt_payoff
    from app.routers.loans import collect_debts, list_loans, loans_summary
    from app.services import debt_plan, plan_inputs

    saved = plan_inputs.load(db, "loans")[0] or {}
    overrides, base_extra, exclude = saved.get("overrides", {}), saved.get("extra", 0.0), saved.get("exclude", [])
    rows = list_loans(db=db)["loans"]
    loans = [_loan(db, row, today, overrides.get(row["id"], {})) for row in rows]

    terms = plan_inputs.summary_overrides(overrides, rows)
    s = call_endpoint(loans_summary, extra=base_extra, exclude=",".join(exclude),
                      overrides=json.dumps(terms), db=db)
    never = _never(s["totals"]["months_to_debt_free"])
    totals = {
        **s["totals"],
        "never_pays_off": never,
        **({"months_to_debt_free": None, "debt_free_date": None, "interest_remaining": None} if never else {}),
    }
    if not s["totals"]["loan_count"]:
        totals["debt_free_date"] = None
    current = s["plans"]["current"]

    def scenario(strategy: str, extra: float, rollover: bool = True) -> dict:
        plan = debt_plan.simulate(in_plan, strategy, extra, today, rollover=rollover)
        return _plan(plan, plan["series"], current, today)

    extra = []
    if s["totals"]["loan_count"]:
        in_plan = [d for d in collect_debts(db, terms)[0] if d["id"] not in exclude]
        extra = [
            {
                "extra_per_month": amount,
                # The current schedule plus this amount, highest rate first:
                # nothing else changes, so finished loans' payments stop.
                "current": scenario("avalanche", float(amount), rollover=False),
                "avalanche": scenario("avalanche", base_extra + amount),
                "snowball": scenario("snowball", base_extra + amount),
            }
            for amount in EXTRA_PAYMENTS
        ]
    return {
        "uses_saved_overrides": bool(overrides or base_extra or exclude),
        # Already in `plans`; the scenarios in `extra_payments` add to it.
        "extra_per_month": base_extra,
        "excluded_from_plan": s["excluded_from_plan"],
        "loans": loans,
        "summary": {
            "totals": totals,
            "next_payoff": _step(s["next_payoff"]) if s["next_payoff"] else None,
            "payment_steps": [_step(p) for p in s["payment_steps"]],
            "excluded": s["excluded"],
        },
        "plans": {
            k: _plan(p, s["series"][k], current, today) for k, p in s["plans"].items()
        },
        "extra_payments": extra,
        # Credit cards aren't on the Loans page; Net Worth projects them at
        # the minimum payment.
        "cards_at_minimum": [
            {
                "account_id": d["id"],
                "name": d["name"],
                "balance": d["balance"],
                "rate": d["annual_rate_pct"] / 100 if d["annual_rate_pct"] is not None else None,
                "minimum_payment": d["monthly_payment"],
                "months_remaining": d["months_remaining"],
                "payoff_date": d["payoff_date"],
                "interest_remaining": d["total_interest_remaining"],
                "never_pays_off": d["negative_amortization"],
            }
            for d in debt_payoff(db=db)["debts"] if d["kind"] == "credit_card"
        ],
    }


# ─── Goals ───────────────────────────────────────────────────────────────

def _required_per_month(remaining: float, target: Optional[datetime.date], today: datetime.date) -> Optional[float]:
    """Same sum as the goal card in frontend/src/pages/Goals.jsx."""
    if remaining <= 0 or target is None:
        return None
    months = (target.year - today.year) * 12 + target.month - today.month - (target.day < today.day)
    return round(remaining / months, 2) if months > 0 else None


def build_goals(db: Session, today: datetime.date) -> dict:
    from app.routers.goals import list_goals

    goals = []
    for g in list_goals(db=db):
        remaining = round(max(g.target_amount - g.current_amount, 0.0), 2)
        goals.append({
            "id": g.id,
            "name": g.name,
            "goal_type": g.goal_type,
            "notes": g.notes,
            "current_amount": g.current_amount,
            "target_amount": g.target_amount,
            "remaining": remaining,
            "progress_pct": g.progress_pct,
            "reached": remaining <= 0,
            "target_date": g.target_date,
            "required_per_month": _required_per_month(remaining, g.target_date, today),
            "pace_per_month": g.pace_per_month,
            "projected_date": g.projected_date,
            "on_track": g.on_track,
            "source_account_ids": g.source_account_ids,
        })
    return {
        "goals": goals,
        "counts": {
            "total": len(goals),
            "reached": sum(g["reached"] for g in goals),
            "on_track": sum(g["on_track"] is True for g in goals),
            "behind": sum(g["on_track"] is False for g in goals),
        },
    }


# ─── Paychecks ───────────────────────────────────────────────────────────

def build_paychecks(db: Session, today: datetime.date) -> dict:
    from app.services.pay_schedule import build_income_profile

    p = build_income_profile(db, today)
    earners = [e for e in p["earners"] if not e["hidden"]]
    until = (today + datetime.timedelta(days=PAYDAY_DAYS)).isoformat()
    this_month = today.isoformat()[:7]
    at = next(i for i, m in enumerate(p["months"]) if m["month"] == this_month)
    recent = sorted(
        ({"date": h["date"], "earner": e["key"], "name": e["display_name"], "amount": h["amount"]}
         for e in earners for h in e["history"]),
        key=lambda r: r["date"], reverse=True,
    )
    return {
        "household": p["household"],
        "earners": [
            {
                "key": e["key"],
                "name": e["display_name"],
                "payer": e["payer"],
                "status": e["status"],
                "expected_missed": e["expected_missed"],
                "cadence": e["schedule"]["frequency"],
                "schedule_label": e["schedule"]["label"],
                "typical_net": e["per_check"],
                "monthly": e["normalized_monthly"],
                "baseline_monthly": e["baseline_monthly"],
                "last_paid": e["last_paid"],
                "last_amount": e["last_amount"],
                "next_date": e["next_paydays"][0] if e["next_paydays"] else None,
                "change": e["change"],
                "bonuses": e["extras"][-6:],
            }
            for e in earners
        ],
        # From the month grid: an earner's own next_paydays stops at six,
        # which is only six weeks of weekly pay.
        "upcoming": [
            {"date": c["date"], "earner": c["key"], "name": c["name"], "amount": c["amount"],
             "is_extra": c["is_extra"]}
            for c in sorted((c for m in p["months"] for c in m["paychecks"]), key=lambda c: (c["date"], c["name"]))
            if not c["received"] and today.isoformat() <= c["date"] <= until
        ],
        "recent": recent[:12],
        "months": [
            pick(m, "month", "label", "period", "paycheck_count", "expected_total", "received_total",
                 "extra_checks", "extra_amount", "is_extra_month")
            for m in p["months"][max(at - 3, 0):]
        ],
        "other_income": [
            {"payer": o["payer"], "cadence": o["frequency"], "typical_amount": o["typical_amount"],
             "monthly": o["monthly"], "last_date": o["last_date"]}
            for o in p["other_income"][:MAX_ROWS]
        ],
    }


# ─── Retirement ──────────────────────────────────────────────────────────

# What the Retirement page sends before anyone edits the form (DEFAULTS in
# frontend/src/components/retirement/shared.js). Everything not listed is
# sent at the endpoint's own default.
RETIREMENT_DEFAULTS = {
    "current_age": 35,
    "retirement_age": 65,
    "pension_holder_age": 35,
    "ss_holder_age": 35,
    "ss2_holder_age": 35,
}


def build_retirement(db: Session, today: datetime.date) -> dict:
    from app.routers.retirement import retirement_projection
    from app.services import plan_inputs

    form, saved_at = plan_inputs.load(db, "retirement")
    r = None
    if form is not None:
        try:
            r = call_endpoint(retirement_projection,
                              **{**RETIREMENT_DEFAULTS, **plan_inputs.retirement_args(form)}, db=db)
        except HTTPException:
            pass  # e.g. retiring before today's age: the page shows an error too
    uses_defaults = r is None
    if uses_defaults:
        r = call_endpoint(retirement_projection, **RETIREMENT_DEFAULTS, db=db)
    bands = {b["year"]: b for b in (r["monte_carlo"] or {}).get("year_by_year_pct", [])}

    def point(row: dict) -> dict:
        b = bands.get(row["year"])
        return {
            "age": row["age"],
            "year": today.year + row["year"],
            "phase": row["phase"],
            "balance": row["balance"],
            "band": pick(b, "balance_p10", "balance_p50", "balance_p90") if b else None,
        }

    most = r["max_sustainable"] or {}
    return {
        "uses_default_inputs": uses_defaults,
        "inputs_saved_at": None if uses_defaults else saved_at,
        "inputs": pick(r["inputs"], "current_age", "retirement_age", "return_rate", "retirement_return_rate",
                       "desired_annual_income", "annual_contribution", "contribution_source", "withdrawal_rate",
                       "inflation_rate"),
        "summary": {
            **pick(r, "current_assets", "projected_balance", "effective_fi_number", "gap", "on_track", "fi_hit_age",
                   "depleted_age", "end_balance", "sustainable_income", "combined_sustainable_income",
                   "monthly_contribution_to_close_gap"),
            "max_sustainable_income": most.get("amount"),
            "success_probability": (r["monte_carlo"] or {}).get("success_probability"),
        },
        "series": [
            {"age": r["inputs"]["current_age"], "year": today.year, "phase": "now",
             "balance": r["current_assets"], "band": None},
            *(point(row) for row in r["year_by_year"]),
        ],
        "sensitivity": r["sensitivity"],
    }


# ─── Investments + trading tax ───────────────────────────────────────────

def _portfolio_history(db: Session, today: datetime.date) -> list[dict]:
    """Total value of the open investment accounts on each snapshot day.

    Days missing any of those accounts are left out: linking an account
    would otherwise look like a gain. Daily for 90 days, weekly before.
    """
    ids = [str(a.id) for a in _open_accounts(db) if a.type == "investment" and a.current_balance]
    if not ids:
        return []
    out = []
    for snap in _snapshots(db, today, 365):
        balances = snap.account_balances or {}
        if any(balances.get(i) is None for i in ids):
            continue
        if (today - snap.date).days > HISTORY_DAYS and out:
            if (snap.date - out[-1][0]).days < 7:
                continue
        out.append((snap.date, round(sum(balances[i] for i in ids), 2)))
    return [{"date": d, "value": v} for d, v in out]


def _measured_gain(holdings: list[Holding]) -> Optional[dict]:
    """Gain over the holdings that report a cost basis, and only those.

    The web's total subtracts the known basis from everything invested, so an
    account without cost basis counts as pure gain there. The phone's Wealth
    tab already leaves those out; this keeps the two phone screens agreeing.
    """
    invested = [h for h in holdings if not _is_cash(h)]
    known = [h for h in invested if h.cost_basis and h.cost_basis > 0]
    basis = sum(h.cost_basis for h in known)
    if not known:
        return None
    value = sum(h.institution_value or 0.0 for h in known)
    total = sum(h.institution_value or 0.0 for h in invested)
    return {
        "value": round(value, 2),
        "cost_basis": round(basis, 2),
        "gain": round(value - basis, 2),
        "gain_pct": round((value - basis) / basis * 100, 2),
        "holdings_share": round(value / total, 4) if total > 0 else None,
    }


def _is_cash(h: Holding) -> bool:
    s = h.security
    return bool(s and (s.is_cash_equivalent or (s.type or "").lower() == "cash"))


def _trading_tax(db: Session) -> dict:
    from app.routers.investments import trading_tax
    from app.services import plan_inputs

    saved = plan_inputs.load(db, "tax_rates")[0]
    if saved:
        rates = {"ordinary_marginal_rate": saved["ordinary"] / 100, "ltcg_rate": saved["ltcg"] / 100,
                 "state_rate": saved["state"] / 100}
    else:
        defaults = inspect.signature(trading_tax).parameters
        rates = {k: defaults[k].default.default for k in ("ordinary_marginal_rate", "ltcg_rate", "state_rate")}
    t = call_endpoint(trading_tax, **rates, db=db)
    watch = t["wash_watch"]
    return {
        "year": t["year"],
        "uses_default_rates": saved is None,
        "rates": {
            "ordinary": rates["ordinary_marginal_rate"],
            "long_term": rates["ltcg_rate"],
            "state": rates["state_rate"],
        },
        "realized": pick(t["summary"], "st_gain", "st_loss", "st_net", "lt_gain", "lt_loss", "lt_net",
                         "net_realized", "wash_sale_disallowed", "match_count"),
        "excludes_tax_advantaged": t["excludes_tax_advantaged"],
        "excluded_account_count": t["excluded_account_count"],
        # Negative = a loss that lowers other tax.
        "estimated_tax": t["tax"]["estimated_tax_total"],
        "loss_carryover": t["tax"]["carryover_to_next_year"],
        "do_not_rebuy": [
            {
                "ticker": w["symbol"],
                "until": w["safe_to_rebuy_on"],
                "days_left": w["days_left"],
                "loss": w["loss"],
                "accounts": w["accounts"],
                "estimated": w["estimated"],
            }
            for w in watch["do_not_rebuy"]
        ],
        "cannot_harvest_yet": [
            {
                "ticker": w["symbol"],
                "ok_on": w["harvest_ok_on"],
                "days_left": w["days_left"],
                # None when the purchase is inferred from positions.
                "last_buy_date": w["last_buy_date"],
                "unrealized_loss": w["unrealized_loss"],
                "accounts": w["accounts"],
                "estimated": w["estimated"],
            }
            for w in watch["cannot_harvest_yet"]
        ],
        "harvest_candidates": [
            {
                "ticker": c["symbol"],
                "unrealized_loss": c["unrealized_loss"],
                "estimated_tax_savings": c["estimated_tax_savings"],
                "term": c["term"],
                "wash_sale_risk": c["wash_sale_risk"],
            }
            for c in t["tlh_candidates"][:MAX_ROWS]
        ],
        "becoming_long_term": [
            {
                "ticker": s["symbol"],
                "days_left": s["days_until_lt"],
                "gain": s["unrealized_gain"],
                "tax_saved_by_waiting": s["savings_from_holding"],
            }
            for s in t["lt_savings"][:MAX_ROWS]
        ],
        "year_end": watch["year_end"],
        # Accounts whose trades lag their positions, so the lists above may
        # be missing recent sells.
        "data_lag": [pick(d, "account_name", "trades_through", "positions_as_of") for d in watch["data_lag"]],
        "unmatched_sells": len(t["unmatched_sells"]),
    }


def build_investments(db: Session, today: datetime.date) -> dict:
    from app.routers.investments import _current_holdings, investments_summary

    s = investments_summary(db=db)
    holdings = _current_holdings(
        db.query(Holding).options(joinedload(Holding.security), joinedload(Holding.account)).all())
    return {
        "totals": {
            "value": s.total_value,
            "cash": s.total_cash,
            "invested": s.total_invested,
            "cost_basis": s.total_cost_basis,
            "gain": s.total_gain_loss,
            "gain_pct": s.total_gain_loss_pct,
            "measured": _measured_gain(holdings),
        },
        "accounts": [
            {
                "account_id": a.account_id,
                "name": a.name,
                "institution": a.institution,
                "subtype": a.subtype,
                "value": a.total_value,
                "cash": a.cash_value,
                "cost_basis": a.cost_basis,
                "gain": a.gain_loss,
                "measured": _measured_gain([h for h in holdings if h.account_id == a.account_id]),
                "share_pct": a.pct_of_portfolio,
                "is_manual": a.is_manual,
                "balance_as_of": a.balance_as_of if a.is_manual else None,
            }
            for a in s.accounts
        ],
        "value_history": _portfolio_history(db, today),
        "tax": _trading_tax(db),
    }


# ─── Research ────────────────────────────────────────────────────────────

def build_research(db: Session, today: datetime.date) -> dict:
    from app.routers.research import list_research_domains
    from app.services.research_join import get_alerts

    domains = list_research_domains()  # the active one first
    active = domains[0]["domain"] if domains else None
    alerts = get_alerts(db, domain=active, today=today) if active else []
    severity = {"high": 0, "med": 0, "low": 0}
    for a in alerts:
        severity[a["severity"]] = severity.get(a["severity"], 0) + 1
    return {
        "active": active,
        "domains": [pick(d, "domain", "title", "active", "as_of", "last_updated", "count") for d in domains],
        "counts": {"total": len(alerts), "held": sum(a["scope"] == "held" for a in alerts), **severity},
        # Worst first, held names before the rest. These are conditions that
        # hold today, not dated events, so there is no date to show.
        "alerts": [
            {
                "ticker": a["ticker"],
                "name": a["name"],
                "severity": a["severity"],
                "type": a["type"],
                "held": a["scope"] == "held",
                # The web text writes this one dollar figure without its sign,
                # and the phone's "hide amounts" only finds money that has one.
                "message": re.sub(r"(unrealized [+-])(?=\d)", r"\1$", a["message"]),
            }
            for a in alerts[:MAX_ALERTS]
        ],
    }


# ─── Bill payment status ─────────────────────────────────────────────────

_DAY = datetime.timedelta(days=1)
_PAYMENT_WORDS = re.compile(r"payment|pymt|autopay|thank", re.I)
_CREDIT_WORDS = re.compile(r"refund|reward|cash ?back|statement credit", re.I)


def _who(t: Transaction) -> str:
    return (t.merchant_name or t.name or "").strip().lower()


def _is_card_payment(t: Transaction, shops: set[str]) -> bool:
    """Payments into a card are flagged as transfers. So, now and then, is a
    refund: the detector pairs equal amounts across accounts."""
    if t.amount >= 0 or not t.is_transfer:
        return False
    text = f"{t.merchant_name or ''} {t.name or ''}"
    if _CREDIT_WORDS.search(text):
        return False
    return bool(_PAYMENT_WORDS.search(text)) or _who(t) not in shops


def _bill(status: str, basis: Optional[str] = None, amount: Optional[float] = None,
          on: Optional[datetime.date] = None) -> dict:
    return {
        "status": status,
        "basis": basis,
        "paid_amount": round(amount, 2) if amount is not None else None,
        "paid_on": on,
    }


def _card_status(db: Session, card: CreditCardDetail, today: datetime.date) -> dict:
    """Payments made since the statement closed, against that statement."""
    issued, due, owed = card.last_statement_issue_date, card.next_payment_due_date, card.last_statement_balance
    # A due date more than a cycle after the statement belongs to another one.
    if issued is None or owed is None or not 0 < (due - issued).days <= 45:
        return _bill("unknown")
    if owed <= 0:
        return _bill("paid", "nothing_owed")

    # Strictly after: one made on the closing day may already be in the
    # statement.
    moves = (
        db.query(Transaction)
        .filter(
            Transaction.account_id == card.account_id,
            Transaction.date > issued,
            Transaction.date <= today,
            Transaction.pending.isnot(True),
        )
        .all()
    )
    charges = db.query(Transaction).filter(
        Transaction.account_id == card.account_id, Transaction.amount > 0, Transaction.is_transfer.is_(False))
    shops = {_who(t) for t in charges}
    payments = [t for t in moves if _is_card_payment(t, shops)]
    if any(abs(t.amount + p.amount) < 0.01 and t.date >= p.date for t in moves if t.amount > 0 for p in payments):
        return _bill("unknown")  # looks like a payment that bounced
    # The day after closing is too close to call; see also `unsure` below.
    paid = [t for t in payments if t.date > issued + _DAY]
    unsure = len(paid) < len(payments)
    total, on, basis = -sum(t.amount for t in paid), max((t.date for t in paid), default=None), "transactions"
    reported = card.last_payment_amount or 0.0
    if card.last_payment_date and issued < card.last_payment_date <= today and reported > total:
        total, on, basis = reported, card.last_payment_date, "bank_reported"

    minimum = card.minimum_payment_amount
    full = total >= owed - 0.01
    if full or (minimum and total >= minimum - 0.01):
        if card.is_overdue:
            return _bill("unknown")  # the bank disagrees
        return _bill("paid" if full else "minimum_met", basis, total, on)
    # Long past due with nothing newer means the bank stopped reporting.
    if unsure or (total <= 0 and (today - due).days > 31):
        return _bill("unknown")
    return _bill("partial", basis, total, on) if total > 0 else _bill("not_seen")


def _mortgage_status(db: Session, loan: MortgageDetail, today: datetime.date) -> dict:
    due, owed = loan.next_payment_due_date, loan.next_monthly_payment
    if not owed or owed <= 0 or (loan.past_due_amount or 0) > 0 or (today - due).days > 31:
        return _bill("unknown")
    # Earlier than this, a payment could be a late one for the month before.
    start = due - 10 * _DAY
    if loan.last_payment_date and start <= loan.last_payment_date <= today:
        amount = loan.last_payment_amount or 0.0
        if amount >= owed - 0.01:
            return _bill("paid", "bank_reported", amount, loan.last_payment_date)
        return _bill("unknown")
    # The same amount to the cent leaving a bank account. A round amount
    # matches too many other things to count as proof.
    if owed % 50 >= 0.01:
        bank = (
            db.query(Transaction)
            .join(Account, Account.id == Transaction.account_id)
            .filter(
                Account.type == "depository",
                Transaction.date >= start - 3 * _DAY,
                Transaction.date <= today,
                Transaction.pending.isnot(True),
            )
        )
        match = bank.filter(Transaction.date >= start, Transaction.amount > owed - 0.005,
                            Transaction.amount < owed + 0.005).all()
        # The same amount arriving in another bank account: money moved, not paid.
        moved = bank.filter(Transaction.amount > -owed - 0.005, Transaction.amount < -owed + 0.005).first()
        if len(match) == 1 and not moved:
            return _bill("paid", "transactions", match[0].amount, match[0].date)
    return _bill("not_seen")


def build_bills(db: Session, today: datetime.date) -> dict:
    """Has each bill the phone lists been paid? Keyed by the phone's bill id.

    "not_seen" means no payment has reached the laptop, which is not proof
    that none was made. "unknown" means the data can't support an answer.
    """
    from app.routers.bills import collect_upcoming_bills

    out = {}
    for b in collect_upcoming_bills(db, days_ahead=60, include_overdue=True, today=today):
        model, status = ((MortgageDetail, _mortgage_status) if b.kind == "mortgage"
                         else (CreditCardDetail, _card_status))
        detail = db.query(model).filter_by(account_id=b.account_id).first()
        out[f"{b.account_id}:{b.kind}"] = {"due_date": b.due_date, **status(db, detail, today)}
    return {"bills": out}


# ─── Account history ─────────────────────────────────────────────────────

def _snapshots(db: Session, today: datetime.date, days: int) -> Iterable[NetWorthSnapshot]:
    return (
        db.query(NetWorthSnapshot)
        .filter(NetWorthSnapshot.date > today - datetime.timedelta(days=days), NetWorthSnapshot.date <= today)
        .order_by(NetWorthSnapshot.date)
        .all()
    )


def build_account_history(db: Session, today: datetime.date) -> dict:
    """Balances from the daily net-worth snapshots, one column per day."""
    snaps = [s for s in _snapshots(db, today, HISTORY_DAYS) if s.account_balances]
    accounts = []
    for a in _open_accounts(db):
        balances = [s.account_balances.get(str(a.id)) for s in snaps]
        if any(b is not None for b in balances):
            accounts.append({
                "account_id": a.id,
                "balances": [round(b, 2) if b is not None else None for b in balances],
            })
    return {"dates": [s.date for s in snaps] if accounts else [], "accounts": accounts}


# ─── All of them ─────────────────────────────────────────────────────────

BUILDERS: dict[str, Callable[[Session, datetime.date], dict]] = {
    "recurring": build_recurring,
    "cashflow": build_cashflow,
    "loans": build_loans,
    "goals": build_goals,
    "paychecks": build_paychecks,
    "retirement": build_retirement,
    "investments": build_investments,
    "research": build_research,
    "bills": build_bills,
    "account_history": build_account_history,
}

VERSIONS = {key: 1 for key in BUILDERS}


def build_docs(db: Session, today: datetime.date, keys: Optional[Iterable[str]] = None) -> dict:
    """{key: {ok, version, ms, data} | {ok, error}} for the requested keys."""
    out: dict[str, dict] = {}
    for key in (BUILDERS if keys is None else keys):
        if key not in BUILDERS:
            out[key] = {"ok": False, "error": "unknown_key"}
            continue
        started = time.perf_counter()
        try:
            data = to_json(BUILDERS[key](db, today))
        except Exception:  # noqa: BLE001 — one document must not cost the phone the rest
            log.exception("mobile doc %s failed", key)
            db.rollback()
            out[key] = {"ok": False, "error": "build_failed"}
            continue
        ms = round((time.perf_counter() - started) * 1000)
        out[key] = {"ok": True, "version": VERSIONS[key], "ms": ms, "data": data}
    return out
