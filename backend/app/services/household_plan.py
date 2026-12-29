"""One timeline for the whole household: cash, investments, loans and goals.

Loans, Goals, Cash Flow and Retirement each project their own corner. This
module runs them together month by month so a single change (an extra loan
payment, a big purchase, a raise) shows up everywhere it lands: the debt-free
date, each goal's date, the cash low point and net worth years out.

Pure: `simulate` and `compare` take plain numbers. The router
(app/routers/household_plan.py) reads today's balances and averages.

How a month runs, in order:
  1. cash earns interest; investments and other assets grow
  2. every loan accrues interest and takes its scheduled payment
  3. any extra debt payment goes to the highest-rate loan still open
  4. take-home pay comes in, spending goes out, one-time amounts land
  5. whatever is left stays in cash

Goals are earmarks on cash, not separate pots: they fill in target-date order
from the cash built up since today.
"""
from __future__ import annotations

import datetime
from typing import Optional

MAX_MONTHS = 40 * 12
MILESTONE_YEARS = (1, 5, 10, 20, 30, 40)


def month_label(start: datetime.date, months_ahead: int) -> str:
    """'YYYY-MM' for the month `months_ahead` after `start`'s."""
    index = start.year * 12 + (start.month - 1) + months_ahead
    return f"{index // 12:04d}-{index % 12 + 1:02d}"


def _monthly(rate: float) -> float:
    """An annual growth rate as the monthly rate that compounds to it."""
    return (1.0 + rate) ** (1.0 / 12.0) - 1.0


def simulate(
    start: dict, flows: dict, assumptions: dict, levers: Optional[dict] = None,
    months: int = 120, start_date: Optional[datetime.date] = None,
) -> dict:
    """Run the household forward `months` months.

    start:       cash, investments, other_assets, other_debts,
                 debts [{id, name, balance, rate, payment}],
                 goals [{id, name, remaining, target_date}]
    flows:       income, spending (besides loan payments), contributions
                 (into investments from outside take-home pay), all per month
    assumptions: investment_return, cash_yield, income_growth, inflation,
                 home_growth as decimals; cash_floor in dollars
    levers:      extra_debt_payment, monthly_spending_change,
                 monthly_income_change, monthly_investing,
                 one_time [{label, amount, month}]
    """
    start_date = start_date or datetime.date.today()
    months = max(1, min(int(months), MAX_MONTHS))
    levers = levers or {}
    a = assumptions

    cash0 = float(start.get("cash") or 0)
    cash = cash0
    investments = float(start.get("investments") or 0)
    other_assets = float(start.get("other_assets") or 0)
    other_debts = float(start.get("other_debts") or 0)
    debts = [
        {"id": d["id"], "name": d["name"], "balance": max(0.0, float(d["balance"] or 0)),
         "rate": max(0.0, float(d.get("rate") or 0)), "payment": max(0.0, float(d.get("payment") or 0)),
         "paid_off_month": None, "interest": 0.0}
        for d in start.get("debts") or []
    ]
    for d in debts:
        if d["balance"] <= 0.005:
            d["paid_off_month"] = 0
    owed_now = sum(d["balance"] for d in debts)
    scheduled_now = sum(d["payment"] for d in debts if d["balance"] > 0.005)

    income = float(flows.get("income") or 0) + float(levers.get("monthly_income_change") or 0)
    spending = max(0.0, float(flows.get("spending") or 0) + float(levers.get("monthly_spending_change") or 0))
    contributions = float(flows.get("contributions") or 0)
    extra = max(0.0, float(levers.get("extra_debt_payment") or 0))
    investing = max(0.0, float(levers.get("monthly_investing") or 0))
    one_time: dict[int, float] = {}
    for event in levers.get("one_time") or []:
        month = int(event.get("month") or 0)
        if 0 <= month <= MAX_MONTHS:
            # "Now" lands in the first month.
            one_time[max(1, month)] = one_time.get(max(1, month), 0.0) + float(event.get("amount") or 0)

    invest_rate = _monthly(float(a.get("investment_return") or 0))
    cash_rate = float(a.get("cash_yield") or 0) / 12.0
    home_rate = _monthly(float(a.get("home_growth") or 0))
    floor = float(a.get("cash_floor") or 0)

    goals = sorted(
        ({"id": g["id"], "name": g["name"], "remaining": max(0.0, float(g.get("remaining") or 0)),
          "target_date": g.get("target_date"), "reached_month": None} for g in start.get("goals") or []),
        key=lambda g: (g["target_date"] is None, g["target_date"] or "", g["id"]),
    )

    def owed() -> float:
        return sum(d["balance"] for d in debts)

    def net_worth() -> float:
        return cash + investments + other_assets - owed() - other_debts

    def check_goals(month: int) -> None:
        built, needed = cash - cash0, 0.0
        for g in goals:
            needed += g["remaining"]
            if g["reached_month"] is None and built >= needed - 0.005:
                g["reached_month"] = month

    check_goals(0)
    series = [{"month": 0, "date": month_label(start_date, 0), "cash": round(cash),
               "investments": round(investments), "debt": round(owed()), "net_worth": round(net_worth())}]
    low = {"amount": cash, "month": 0}
    below_floor_month = None
    interest_paid = 0.0          # over the life of the loans
    interest_in_horizon = 0.0
    extra_paid = 0.0
    never_shrinks = set()

    # Loans and goals are followed to the end even when that is past the
    # horizon, so "debt-free in 2049" can be said on a ten-year chart.
    for month in range(1, MAX_MONTHS + 1):
        if month > months and all(d["balance"] <= 0.005 for d in debts) and all(
                g["reached_month"] is not None for g in goals):
            break
        year = (month - 1) // 12
        if cash > 0:
            cash *= 1.0 + cash_rate
        investments *= 1.0 + invest_rate
        other_assets *= 1.0 + home_rate

        paid = 0.0
        for d in debts:
            if d["balance"] <= 0.005:
                continue
            interest = d["balance"] * d["rate"] / 12.0
            if d["payment"] <= interest + 0.005:
                never_shrinks.add(d["id"])
            payment = min(d["payment"], d["balance"] + interest)
            d["balance"] += interest - payment
            d["interest"] += interest
            interest_paid += interest
            if month <= months:
                interest_in_horizon += interest
            paid += payment
        pool = extra
        for d in sorted(debts, key=lambda d: -d["rate"]):
            if pool <= 0.005:
                break
            if d["balance"] > 0.005:
                used = min(pool, d["balance"])
                d["balance"] -= used
                pool -= used
                paid += used
                extra_paid += used
        for d in debts:
            if d["balance"] <= 0.005 and d["paid_off_month"] is None:
                d["balance"] = 0.0
                d["paid_off_month"] = month

        growth = (1.0 + float(a.get("income_growth") or 0)) ** year
        prices = (1.0 + float(a.get("inflation") or 0)) ** year
        cash += income * growth - spending * prices - paid - investing + one_time.get(month, 0.0)
        investments += contributions * growth + investing

        check_goals(month)
        if month > months:
            continue
        if cash < low["amount"]:
            low = {"amount": cash, "month": month}
        if below_floor_month is None and cash < floor - 0.005:
            below_floor_month = month
        series.append({"month": month, "date": month_label(start_date, month), "cash": round(cash),
                       "investments": round(investments), "debt": round(owed()), "net_worth": round(net_worth())})

    open_debts = [d for d in debts if d["paid_off_month"] is None]
    debt_free_month = None if open_debts or not debts else max(d["paid_off_month"] for d in debts)
    label = lambda m: None if m is None else month_label(start_date, m)   # noqa: E731
    return {
        "months": months,
        "series": series,
        "end": series[-1],
        "milestones": [
            {"years": y, **{k: series[y * 12][k] for k in ("date", "net_worth", "cash", "investments", "debt")}}
            for y in MILESTONE_YEARS if y * 12 <= months
        ],
        "debt_free_month": debt_free_month,
        "debt_free_date": label(debt_free_month),
        "interest_paid": round(interest_paid, 2),
        "interest_paid_in_horizon": round(interest_in_horizon, 2),
        "extra_paid": round(extra_paid, 2),
        "debts": [
            {"id": d["id"], "name": d["name"], "paid_off_month": d["paid_off_month"],
             "within_horizon": d["paid_off_month"] is not None and d["paid_off_month"] <= months,
             "paid_off_date": label(d["paid_off_month"]),
             "interest_paid": round(d["interest"], 2), "never_shrinks": d["id"] in never_shrinks}
            for d in debts
        ],
        "goals": [
            {"id": g["id"], "name": g["name"], "target_date": g["target_date"],
             "reached_month": g["reached_month"], "reached_date": label(g["reached_month"]),
             "on_time": (None if not g["target_date"] or g["reached_month"] is None
                         else label(g["reached_month"]) <= g["target_date"][:7])}
            for g in goals
        ],
        "cash_low": {"amount": round(low["amount"], 2), "month": low["month"], "date": label(low["month"])},
        "below_floor_month": below_floor_month,
        "below_floor_date": label(below_floor_month),
        # What is left of a month's pay today, before any growth.
        "monthly_surplus_now": round(income - spending - scheduled_now - min(extra, owed_now) - investing, 2),
    }


def has_levers(levers: Optional[dict]) -> bool:
    levers = levers or {}
    return any(float(levers.get(k) or 0) for k in (
        "extra_debt_payment", "monthly_spending_change", "monthly_income_change", "monthly_investing",
    )) or any(float(e.get("amount") or 0) for e in levers.get("one_time") or [])


def _months_apart(a: Optional[int], b: Optional[int]) -> Optional[int]:
    return None if a is None or b is None else a - b


def compare(
    start: dict, flows: dict, assumptions: dict, levers: Optional[dict],
    months: int = 120, start_date: Optional[datetime.date] = None,
) -> dict:
    """The plan as things stand, the plan with `levers`, and what moved."""
    baseline = simulate(start, flows, assumptions, None, months, start_date)
    if not has_levers(levers):
        return {"baseline": baseline, "scenario": None, "diff": None}
    scenario = simulate(start, flows, assumptions, levers, months, start_date)
    base_goals = {g["id"]: g for g in baseline["goals"]}
    return {
        "baseline": baseline,
        "scenario": scenario,
        "diff": {
            # Positive = sooner with the change.
            "debt_free_months_sooner": _months_apart(baseline["debt_free_month"], scenario["debt_free_month"]),
            "interest_saved": round(baseline["interest_paid"] - scenario["interest_paid"], 2),
            "net_worth_change_at_end": scenario["end"]["net_worth"] - baseline["end"]["net_worth"],
            "cash_change_at_end": scenario["end"]["cash"] - baseline["end"]["cash"],
            "investments_change_at_end": scenario["end"]["investments"] - baseline["end"]["investments"],
            "cash_low_change": round(scenario["cash_low"]["amount"] - baseline["cash_low"]["amount"], 2),
            "goals": [
                {"id": g["id"], "name": g["name"],
                 "baseline_date": base_goals[g["id"]]["reached_date"], "scenario_date": g["reached_date"],
                 "months_sooner": _months_apart(base_goals[g["id"]]["reached_month"], g["reached_month"])}
                for g in scenario["goals"]
            ],
            "milestones": [
                {"years": s["years"], "date": s["date"], "net_worth_change": s["net_worth"] - b["net_worth"]}
                for b, s in zip(baseline["milestones"], scenario["milestones"])
            ],
        },
    }
