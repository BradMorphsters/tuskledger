"""Whole-year federal and state income tax estimate.

One pure function: the year's income, deductions and payments in, the lines of
a simplified Form 1040 out. The router (app/routers/tax_estimate.py) gathers
what the app already knows (realized gains, business profit) and what the owner
typed (wages, withholding) and calls `estimate`.

It is an estimate for planning, not a return. What it leaves out is listed in
`LEFT_OUT`, and every shortcut that applies to a given answer is named in that
answer's `notes`.

Figures: Rev. Proc. 2024-40 as amended by Pub. L. 119-21 (tax year 2025) and
Rev. Proc. 2025-32 (tax year 2026). The retirement projection keeps its own
table in services/tax.py because it plans in today's dollars; this module
needs the real figures for one named year.
"""
from __future__ import annotations

import math
from typing import Optional

INF = float("inf")
RATES = (0.10, 0.12, 0.22, 0.24, 0.32, 0.35, 0.37)

# The top of each of the first six brackets; the seventh has none.
YEARS: dict[int, dict] = {
    2025: {
        "brackets": {
            "mfj": (23850, 96950, 206700, 394600, 501050, 751600),
            "single": (11925, 48475, 103350, 197300, 250525, 626350),
            "hoh": (17000, 64850, 103350, 197300, 250500, 626350),
        },
        "standard_deduction": {"mfj": 31500, "single": 15750, "hoh": 23625},
        # Long-term gains and qualified dividends: top of the 0% and 15% bands.
        "ltcg": {"mfj": (96700, 600050), "single": (48350, 533400), "hoh": (64750, 566700)},
        "ss_wage_base": 176100,
        "child_credit": 2200,
        # Student loan interest: where the deduction starts and stops shrinking.
        "student_loan_phaseout": {"mfj": (170000, 200000), "single": (85000, 100000), "hoh": (85000, 100000)},
    },
    2026: {
        "brackets": {
            "mfj": (24800, 100800, 211400, 403550, 512450, 768700),
            "single": (12400, 50400, 105700, 201775, 256225, 640600),
            "hoh": (17700, 67450, 105700, 201750, 256200, 640600),
        },
        "standard_deduction": {"mfj": 32200, "single": 16100, "hoh": 24150},
        "ltcg": {"mfj": (98900, 613700), "single": (49450, 545500), "hoh": (66200, 579600)},
        "ss_wage_base": 184500,
        "child_credit": 2200,
        "student_loan_phaseout": {"mfj": (175000, 205000), "single": (85000, 100000), "hoh": (85000, 100000)},
    },
}

# Set by statute, not indexed.
OTHER_DEPENDENT_CREDIT = 500
CHILD_CREDIT_PHASEOUT = {"mfj": 400000, "single": 200000, "hoh": 200000}
NIIT_RATE = 0.038
SURTAX_THRESHOLD = {"mfj": 250000, "single": 200000, "hoh": 200000}   # NIIT and Additional Medicare
ADDITIONAL_MEDICARE_RATE = 0.009
CAPITAL_LOSS_LIMIT = 3000.0
STUDENT_LOAN_INTEREST_MAX = 2500.0
SE_NET_FACTOR = 0.9235
SE_MINIMUM = 400.0
QBI_RATE = 0.20
UNDERPAYMENT_FLOOR = 1000.0
PRIOR_YEAR_HIGH_INCOME = 150000.0

FILINGS = ("mfj", "single", "hoh")

LEFT_OUT = (
    "Alternative minimum tax",
    "The refundable part of the child tax credit and the earned income credit",
    "Limits on the business income deduction above the income threshold",
    "Deductions for tips, overtime, car loan interest and seniors (enter them under other deductions)",
    "State brackets, credits and local taxes: the state figure is one flat rate",
)

# Every number `estimate` reads. Anything missing counts as zero.
NUMERIC_FIELDS = (
    "wages", "federal_withheld", "state_withheld",
    "interest", "ordinary_dividends", "qualified_dividends", "other_income",
    "business_profit", "st_net", "lt_net", "carryover_st", "carryover_lt",
    "hsa_deduction", "ira_deduction", "student_loan_interest", "other_adjustments",
    "itemized_deductions", "other_deductions",
    "children", "other_dependents", "other_credits",
    "estimated_payments", "state_estimated_payments",
    "state_rate", "state_subtractions",
    "prior_year_tax", "prior_year_agi",
)


def figures_for(year: int) -> tuple[dict, int]:
    """The figures for `year` and the year they are really for: the nearest
    known year when `year` itself hasn't been published here."""
    if year in YEARS:
        return YEARS[year], year
    known = min(YEARS, key=lambda y: (abs(y - year), -y))
    return YEARS[known], known


def bracket_tax(taxable: float, tops: tuple) -> float:
    """Tax on ordinary taxable income through the seven brackets."""
    tax, floor = 0.0, 0.0
    for top, rate in zip((*tops, INF), RATES):
        if taxable <= floor:
            break
        tax += (min(taxable, top) - floor) * rate
        floor = top
    return tax


def bracket_rate(taxable: float, tops: tuple) -> float:
    """The bracket the last dollar of ordinary taxable income sits in."""
    for top, rate in zip((*tops, INF), RATES):
        if taxable <= top:
            return rate
    return RATES[-1]


def preferential_tax(preferential: float, ordinary_taxable: float, bands: tuple) -> dict:
    """Tax on long-term gains and qualified dividends, which stack on top of
    ordinary taxable income and fill the 0%, 15% and 20% bands in turn."""
    zero_top, fifteen_top = bands
    at_zero = max(0.0, min(preferential, zero_top - ordinary_taxable))
    at_fifteen = max(0.0, min(preferential - at_zero, fifteen_top - (ordinary_taxable + at_zero)))
    at_twenty = max(0.0, preferential - at_zero - at_fifteen)
    return {
        "at_zero": at_zero, "at_fifteen": at_fifteen, "at_twenty": at_twenty,
        "tax": at_fifteen * 0.15 + at_twenty * 0.20,
    }


def net_capital_gains(st: float, lt: float) -> dict:
    """Schedule D's netting. `st` and `lt` are the year's nets after any loss
    carried in. Returns what joins income, how much of it gets the long-term
    rates, and the loss carried to next year."""
    total = st + lt
    if total < 0:
        deducted = max(total, -CAPITAL_LOSS_LIMIT)
        used = -deducted
        # The deduction comes out of short-term losses first.
        if st < 0 and lt < 0:
            carry_st = max(0.0, -st - used)
            carry_lt = -lt - max(0.0, used + st)
        elif st < 0:
            carry_st, carry_lt = -total - used, 0.0
        else:
            carry_st, carry_lt = 0.0, -total - used
        return {"in_income": deducted, "preferential": 0.0,
                "carryover_st": carry_st, "carryover_lt": carry_lt}
    # A net long-term gain keeps its rate only to the extent it survives a
    # short-term loss.
    preferential = max(0.0, min(lt, total)) if lt > 0 else 0.0
    return {"in_income": total, "preferential": preferential, "carryover_st": 0.0, "carryover_lt": 0.0}


def _numbers(inputs: dict) -> dict:
    out = {}
    for key in NUMERIC_FIELDS:
        value = inputs.get(key)
        try:
            value = float(value) if value not in (None, "") else 0.0
        except (TypeError, ValueError):
            value = 0.0
        out[key] = value if math.isfinite(value) else 0.0
    return out


def _compute(inputs: dict) -> dict:
    """The whole calculation, unrounded."""
    year = int(inputs.get("year") or 0)
    filing = inputs.get("filing") if inputs.get("filing") in FILINGS else "mfj"
    fig, figures_year = figures_for(year)
    n = _numbers(inputs)
    notes: list[str] = []
    if figures_year != year:
        notes.append(f"The {year} brackets aren't in the app yet, so this uses {figures_year}'s.")

    # Capital gains. Carryovers are entered as positive losses.
    gains = net_capital_gains(n["st_net"] - abs(n["carryover_st"]), n["lt_net"] - abs(n["carryover_lt"]))

    # Self-employment tax (Schedule SE).
    profit = n["business_profit"]
    se_base = profit * SE_NET_FACTOR if profit * SE_NET_FACTOR >= SE_MINIMUM else 0.0
    se_social_security = 0.124 * min(se_base, fig["ss_wage_base"])
    se_tax = se_social_security + 0.029 * se_base
    half_se = se_tax / 2
    if se_base and n["wages"] + se_base > fig["ss_wage_base"]:
        notes.append("Self-employment tax assumes the business owner's own wages leave room under the "
                     "Social Security wage limit. If they don't, it is a little high.")

    qualified = max(0.0, min(n["qualified_dividends"], n["ordinary_dividends"]) if n["ordinary_dividends"]
                    else n["qualified_dividends"])
    dividends = max(n["ordinary_dividends"], qualified)
    total_income = (n["wages"] + n["interest"] + dividends + n["other_income"] + profit + gains["in_income"])

    # Student loan interest shrinks with income (measured before the deduction).
    other_adjustments = half_se + n["hsa_deduction"] + n["ira_deduction"] + n["other_adjustments"]
    start, stop = fig["student_loan_phaseout"][filing]
    magi_for_loans = total_income - other_adjustments
    loan_interest = min(max(n["student_loan_interest"], 0.0), STUDENT_LOAN_INTEREST_MAX)
    if magi_for_loans >= stop:
        loan_deduction = 0.0
    elif magi_for_loans > start:
        loan_deduction = loan_interest * (stop - magi_for_loans) / (stop - start)
    else:
        loan_deduction = loan_interest
    if loan_interest and loan_deduction < loan_interest:
        notes.append("Student loan interest is reduced or lost at this income.")
    adjustments = other_adjustments + loan_deduction
    agi = total_income - adjustments

    standard = fig["standard_deduction"][filing]
    itemizing = n["itemized_deductions"] > standard
    deduction = max(standard, n["itemized_deductions"])
    before_qbi = max(0.0, agi - deduction - n["other_deductions"])
    preferential_income = gains["preferential"] + qualified
    qbi_income = max(0.0, profit - half_se)
    qbi = QBI_RATE * min(qbi_income, max(0.0, before_qbi - preferential_income))
    if qbi and before_qbi > fig["brackets"][filing][3]:
        notes.append("At this income the 20% business income deduction can be limited. It is counted in full here.")
    taxable = max(0.0, before_qbi - qbi)

    preferential = min(taxable, preferential_income)
    ordinary_taxable = taxable - preferential
    tops = fig["brackets"][filing]
    ordinary_tax = bracket_tax(ordinary_taxable, tops)
    pref = preferential_tax(preferential, ordinary_taxable, fig["ltcg"][filing])
    income_tax = ordinary_tax + pref["tax"]

    # Credits. Only the part that offsets income tax is counted.
    excess = max(0.0, agi - CHILD_CREDIT_PHASEOUT[filing])
    family = max(0.0, n["children"] * fig["child_credit"] + n["other_dependents"] * OTHER_DEPENDENT_CREDIT
                 - 50.0 * math.ceil(excess / 1000.0))
    wanted_credits = family + max(0.0, n["other_credits"])
    credits = min(wanted_credits, income_tax)
    if wanted_credits > income_tax + 0.5:
        notes.append("Credits are larger than the income tax. The refundable part isn't counted.")

    threshold = SURTAX_THRESHOLD[filing]
    investment_income = n["interest"] + dividends + max(0.0, gains["in_income"])
    niit = NIIT_RATE * max(0.0, min(investment_income, agi - threshold))
    additional_medicare = ADDITIONAL_MEDICARE_RATE * max(0.0, n["wages"] + se_base - threshold)
    if additional_medicare:
        notes.append("Additional Medicare tax is figured on your wages as entered. Any your employer "
                     "already withheld for it is not in the federal withholding box, so add it there.")

    federal_tax = income_tax - credits + se_tax + niit + additional_medicare
    federal_paid = n["federal_withheld"] + n["estimated_payments"]
    federal_balance = federal_tax - federal_paid

    state_rate = min(max(n["state_rate"], 0.0), 0.15)
    state_taxable = max(0.0, agi - n["state_subtractions"])
    state_tax = state_taxable * state_rate
    state_paid = n["state_withheld"] + n["state_estimated_payments"]
    state_balance = state_tax - state_paid

    return {
        "year": year, "filing": filing, "figures_year": figures_year,
        "wages": n["wages"], "interest": n["interest"], "dividends": dividends,
        "qualified_dividends": qualified, "other_income": n["other_income"],
        "business_profit": profit, "capital_gain_in_income": gains["in_income"],
        "capital_loss_carryover_st": gains["carryover_st"], "capital_loss_carryover_lt": gains["carryover_lt"],
        "total_income": total_income,
        "half_se_tax_deduction": half_se, "student_loan_deduction": loan_deduction,
        "adjustments": adjustments, "agi": agi,
        "standard_deduction": standard, "itemizing": itemizing, "deduction": deduction,
        "other_deductions": n["other_deductions"], "qbi_deduction": qbi, "taxable_income": taxable,
        "ordinary_taxable": ordinary_taxable, "preferential_income": preferential,
        "preferential_at_zero": pref["at_zero"], "preferential_at_fifteen": pref["at_fifteen"],
        "preferential_at_twenty": pref["at_twenty"],
        "ordinary_tax": ordinary_tax, "preferential_tax": pref["tax"], "income_tax": income_tax,
        "credits": credits, "self_employment_tax": se_tax, "niit": niit,
        "additional_medicare_tax": additional_medicare,
        "federal_tax": federal_tax, "federal_withheld": n["federal_withheld"],
        "estimated_payments": n["estimated_payments"], "federal_paid": federal_paid,
        "federal_balance": federal_balance,
        "state_rate": state_rate, "state_taxable": state_taxable, "state_tax": state_tax,
        "state_paid": state_paid, "state_balance": state_balance,
        "total_tax": federal_tax + state_tax, "total_balance": federal_balance + state_balance,
        "bracket_rate": bracket_rate(ordinary_taxable, tops),
        "effective_rate": (federal_tax / total_income) if total_income > 0 else 0.0,
        "notes": notes,
    }


def _safe_harbor(result: dict, numbers: dict) -> dict:
    """Whether enough was paid during the year to avoid the underpayment
    penalty (Form 2210's general rule; the quarter-by-quarter test isn't run)."""
    tax, paid, balance = result["federal_tax"], result["federal_paid"], result["federal_balance"]
    targets = [0.90 * tax]
    prior = numbers["prior_year_tax"]
    prior_known = prior > 0
    if prior_known:
        targets.append(prior * (1.10 if numbers["prior_year_agi"] > PRIOR_YEAR_HIGH_INCOME else 1.00))
    required = max(0.0, min(targets))
    if balance < UNDERPAYMENT_FLOOR:
        status, reason = "safe", "under_floor"
    elif paid >= required:
        status = "safe"
        reason = "prior_year" if prior_known and paid < 0.90 * tax else "ninety_percent"
    else:
        status, reason = "short", "short"
    return {
        "status": status, "reason": reason, "required": required, "paid": paid,
        "shortfall": max(0.0, required - paid) if status == "short" else 0.0,
        "prior_year_known": prior_known,
    }


def _rounded(value, key: str = ""):
    """Dollars to the cent; rates keep four places."""
    if isinstance(value, float):
        return round(value, 4 if "rate" in key else 2)
    if isinstance(value, dict):
        return {k: _rounded(v, k) for k, v in value.items()}
    return value


def _marginal(inputs: dict, base: dict, field: str, step: float = 100.0) -> float:
    """Extra federal + state tax per extra dollar of `field`, by trying it."""
    bumped = _compute({**inputs, field: _numbers(inputs)[field] + step})
    return (bumped["total_tax"] - base["total_tax"]) / step


def apply_what_if(inputs: dict, what_if: Optional[dict]) -> dict:
    """The inputs after a set of moves. Each move is a dollar amount:
    sell_long_term_gain / sell_short_term_gain (a negative gain is a loss),
    pretax_contribution (401(k) or payroll HSA: lowers wages), ira_or_hsa_deduction
    (paid outside payroll), extra_income, extra_payment (an estimated payment)."""
    w = {k: float(v or 0) for k, v in (what_if or {}).items()}
    n = _numbers(inputs)
    return {
        **inputs,
        "lt_net": n["lt_net"] + w.get("sell_long_term_gain", 0.0),
        "st_net": n["st_net"] + w.get("sell_short_term_gain", 0.0),
        "wages": max(0.0, n["wages"] - w.get("pretax_contribution", 0.0)),
        "hsa_deduction": n["hsa_deduction"] + w.get("ira_or_hsa_deduction", 0.0),
        "other_income": n["other_income"] + w.get("extra_income", 0.0),
        "estimated_payments": n["estimated_payments"] + w.get("extra_payment", 0.0),
    }


def estimate(inputs: dict, what_if: Optional[dict] = None) -> dict:
    """The year's estimate. With `what_if`, also the estimate after those moves
    and the difference each makes."""
    base = _compute(inputs)
    numbers = _numbers(inputs)
    out = {
        **base,
        "safe_harbor": _safe_harbor(base, numbers),
        # What one more dollar costs, phase-outs and state included.
        "marginal_rate_ordinary": _marginal(inputs, base, "wages"),
        "marginal_rate_long_term": _marginal(inputs, base, "lt_net"),
        "left_out": list(LEFT_OUT),
    }
    if what_if and any(float(v or 0) for v in what_if.values()):
        changed_inputs = apply_what_if(inputs, what_if)
        changed = _compute(changed_inputs)
        out["what_if"] = {
            **{k: changed[k] for k in (
                "agi", "taxable_income", "federal_tax", "state_tax", "total_tax",
                "federal_balance", "state_balance", "total_balance",
                "capital_loss_carryover_st", "capital_loss_carryover_lt")},
            "safe_harbor": _safe_harbor(changed, _numbers(changed_inputs)),
            "change_in_federal_tax": changed["federal_tax"] - base["federal_tax"],
            "change_in_state_tax": changed["state_tax"] - base["state_tax"],
            "change_in_total_tax": changed["total_tax"] - base["total_tax"],
            "change_in_balance": changed["total_balance"] - base["total_balance"],
            "notes": [x for x in changed["notes"] if x not in base["notes"]],
        }
    return _rounded(out)
