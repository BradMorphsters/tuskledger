"""The owner's saved answers on the planning pages.

The Retirement form, the Trading Tax rates and the Loans page's what-ifs used
to live only in one browser. They are kept here so every browser, and the
phone's documents, plan with the same numbers. The Tax Estimate's wages and
withholding, the What If page's levers and the Monthly Review's checked-off
items are kept here too.

One small JSON file per database (so demo mode never sees real answers) under
backend/var/plan_inputs/, or PLAN_INPUTS_DIR. Each section is stored exactly in
the shape its page uses and is checked again on the way out: a missing, damaged
or outdated section reads as "nothing saved", never as an error.
"""
from __future__ import annotations

import datetime
import json
import math
import os
import tempfile
import threading
import typing
import weakref
from functools import lru_cache
from pathlib import Path
from typing import Annotated, Literal, Optional, Union

from pydantic import BaseModel, ConfigDict, Field, ValidationError, create_model
from sqlalchemy.orm import Session

SECTIONS = ("retirement", "tax_rates", "loans", "tax_estimate", "what_if", "monthly_review")
MAX_BYTES = 64 * 1024


# ─── What each section may contain ───────────────────────────────────────

class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)


class TaxRates(_Strict):
    """Percentages, as typed: 22 is 22%. Bounds match the page's boxes."""
    ordinary: float = Field(ge=0, le=50)
    ltcg: float = Field(ge=0, le=50)
    state: float = Field(ge=0, le=15)


LoanId = Annotated[str, Field(pattern=r"^(acct|liab)-\d{1,12}$")]


class LoanOverride(_Strict):
    rate: Optional[float] = Field(None, ge=0, le=0.30)
    payment: Optional[float] = Field(None, ge=0, le=50000)


class LoanInputs(_Strict):
    overrides: dict[LoanId, LoanOverride] = Field(default_factory=dict, max_length=200)
    extra: float = Field(0.0, ge=0, le=100000)      # more per month, across all loans
    exclude: list[LoanId] = Field(default_factory=list, max_length=200)


_Money = Annotated[float, Field(ge=-1e9, le=1e9)]
_Age = Annotated[int, Field(ge=0, le=120)]
_Label = Annotated[str, Field(max_length=200)]


class OneTimeEvent(_Strict):
    age: _Age
    amount: _Money
    label: Optional[_Label] = None
    bucket: Optional[Literal["taxable", "tax_deferred", "roth", "hsa"]] = None


class StepEvent(_Strict):
    age: _Age
    kind: Literal["contribution", "spending"]
    delta: _Money
    duration_years: int = Field(0, ge=0, le=80)
    label: Optional[_Label] = None


_Dollars = Annotated[float, Field(ge=0, le=1e9)]
_Year = Annotated[str, Field(pattern=r"^20\d\d$")]
_Month = Annotated[str, Field(pattern=r"^20\d\d-(0[1-9]|1[0-2])$")]


class Earner(_Strict):
    """One W-2 (or the last pay stub of the year)."""
    label: Annotated[str, Field(max_length=60)] = ""
    wages: _Dollars = 0.0
    federal_withheld: _Dollars = 0.0
    state_withheld: _Dollars = 0.0


class TaxYearForm(_Strict):
    """One year's answers on the Tax Estimate page. A box left empty (null)
    means "use what the app worked out", where it can work one out."""
    filing: Literal["mfj", "single", "hoh"] = "mfj"
    earners: list[Earner] = Field(default_factory=list, max_length=6)
    interest: Optional[_Dollars] = None
    ordinary_dividends: Optional[_Dollars] = None
    qualified_dividends: Optional[_Dollars] = None
    other_income: Optional[_Money] = None
    business_profit: Optional[_Money] = None
    st_net: Optional[_Money] = None
    lt_net: Optional[_Money] = None
    carryover_st: Optional[_Dollars] = None
    carryover_lt: Optional[_Dollars] = None
    hsa_deduction: Optional[_Dollars] = None
    ira_deduction: Optional[_Dollars] = None
    student_loan_interest: Optional[_Dollars] = None
    other_adjustments: Optional[_Dollars] = None
    itemized_deductions: Optional[_Dollars] = None
    other_deductions: Optional[_Dollars] = None
    children: Optional[int] = Field(None, ge=0, le=20)
    other_dependents: Optional[int] = Field(None, ge=0, le=20)
    other_credits: Optional[_Dollars] = None
    estimated_payments: Optional[_Dollars] = None
    state_estimated_payments: Optional[_Dollars] = None
    state_rate: Optional[float] = Field(None, ge=0, le=15)      # percent, as typed
    state_subtractions: Optional[_Dollars] = None
    prior_year_tax: Optional[_Dollars] = None
    prior_year_agi: Optional[_Dollars] = None


class TaxEstimateInputs(_Strict):
    years: dict[_Year, TaxYearForm] = Field(default_factory=dict, max_length=12)


class PlanEvent(_Strict):
    """A one-time amount: negative is a purchase, positive a windfall."""
    label: Annotated[str, Field(max_length=60)] = ""
    amount: _Money
    month: int = Field(ge=0, le=600)                 # months from now


class WhatIfLevers(_Strict):
    extra_debt_payment: float = Field(0.0, ge=0, le=100000)        # per month
    monthly_spending_change: float = Field(0.0, ge=-100000, le=100000)
    monthly_income_change: float = Field(0.0, ge=-100000, le=100000)
    monthly_investing: float = Field(0.0, ge=0, le=100000)         # more than today
    one_time: list[PlanEvent] = Field(default_factory=list, max_length=20)


class WhatIfAssumptions(_Strict):
    """Percentages, as typed."""
    investment_return: float = Field(6.0, ge=-10, le=20)
    cash_yield: float = Field(2.0, ge=0, le=15)
    income_growth: float = Field(3.0, ge=-10, le=20)
    inflation: float = Field(3.0, ge=0, le=20)
    home_growth: float = Field(3.0, ge=-10, le=20)
    horizon_years: int = Field(10, ge=1, le=40)
    cash_floor: float = Field(0.0, ge=0, le=1e8)
    monthly_income: Optional[_Dollars] = None        # null = the app's average
    monthly_spending: Optional[_Dollars] = None      # besides loan payments
    monthly_contributions: Optional[_Dollars] = None  # into investments, outside take-home pay


class WhatIfInputs(_Strict):
    levers: WhatIfLevers = Field(default_factory=WhatIfLevers)
    assumptions: WhatIfAssumptions = Field(default_factory=WhatIfAssumptions)


class MonthlyReviewInputs(_Strict):
    """Which months are signed off, and the items waved through in each."""
    reviewed: dict[_Month, Annotated[str, Field(max_length=40)]] = Field(default_factory=dict, max_length=240)
    dismissed: dict[_Month, Annotated[list[Annotated[str, Field(max_length=80)]], Field(max_length=500)]] = Field(
        default_factory=dict, max_length=240)


_Blank = Literal[""]        # an emptied number box
_Who = Literal["you", "spouse"]
# Query parameters the page works out from its own fields (see retirement_args).
_DERIVED = {"db", "pension_annual", "one_time_expenses_json", "step_events_json"}


@lru_cache(maxsize=1)
def _retirement_model() -> type[BaseModel]:
    """The form's fields, with the projection endpoint's own types and bounds,
    so the two can't drift apart."""
    import inspect

    from app.routers.retirement import retirement_projection

    hints = typing.get_type_hints(retirement_projection)
    fields: dict = {}
    for name, param in inspect.signature(retirement_projection).parameters.items():
        if name in _DERIVED:
            continue
        kind = next(t for t in (typing.get_args(hints[name]) or (hints[name],)) if t is not type(None))
        kind = Annotated[(kind, *param.default.metadata)] if param.default.metadata else kind
        # An empty box means "use the default", except where there isn't one.
        fields[name] = (kind if param.default.is_required() else Union[_Blank, None, kind], None)
    fields.update(
        interpret_target_as=(Literal["gross", "net"], "gross"),
        sequence_stress_preset=(
            Literal["none", "bad_3", "lost_decade", "recession_5", "inflation_shock"], "none"),
        pension_salary_basis=(Union[_Blank, None, Annotated[float, Field(ge=0, le=1e9)]], None),
        pension_pct=(Union[_Blank, None, Annotated[float, Field(ge=0, le=100)]], None),
        pension_holder=(_Who, "you"),
        ss_holder=(_Who, "you"),
        ss2_holder=(_Who, "spouse"),
        one_time_expenses=(Annotated[list[OneTimeEvent], Field(max_length=100)], []),
        step_events=(Annotated[list[StepEvent], Field(max_length=100)], []),
    )
    return create_model("RetirementForm", __base__=_Strict, **fields)


def _model(section: str) -> type[BaseModel]:
    return {
        "tax_rates": TaxRates, "loans": LoanInputs, "tax_estimate": TaxEstimateInputs,
        "what_if": WhatIfInputs, "monthly_review": MonthlyReviewInputs,
    }.get(section) or _retirement_model()


def _clean(section: str, raw: Union[bytes, dict]) -> dict:
    model = _model(section)
    parsed = model.model_validate(raw) if isinstance(raw, dict) else model.model_validate_json(raw)
    return parsed.model_dump(mode="json", exclude_unset=True)


# ─── Storage ─────────────────────────────────────────────────────────────

_LOCK = threading.RLock()
# In-memory databases (tests) never reach the disk.
_MEMORY: "weakref.WeakKeyDictionary" = weakref.WeakKeyDictionary()


def _path(db: Session) -> Optional[Path]:
    database = getattr(db.get_bind().url, "database", None)
    if not database or database == ":memory:":
        return None
    return file_for(Path(database))


def file_for(database: Path) -> Path:
    """Where the answers for this database file are kept."""
    from app.config import settings

    configured = (settings.PLAN_INPUTS_DIR or "").strip()
    base = (Path(os.path.expanduser(configured)) if configured
            else Path(__file__).resolve().parents[2] / "var" / "plan_inputs")
    return base / f"{database.stem}.json"


def _read(db: Session) -> dict:
    """{section: {"value": ..., "saved_at": ...}}, whatever state the file is in."""
    path = _path(db)
    if path is None:
        text = _MEMORY.get(db.get_bind(), "{}")
    else:
        try:
            text = path.read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError):
            return {}
    try:
        sections = json.loads(text).get("sections", {})
        return {k: v for k, v in sections.items() if k in SECTIONS and isinstance(v, dict)}
    except (ValueError, AttributeError):
        return {}


def _write(db: Session, sections: dict) -> None:
    text = json.dumps({"version": 1, "sections": sections}, indent=2)
    path = _path(db)
    if path is None:
        _MEMORY[db.get_bind()] = text
        return
    path.parent.mkdir(parents=True, exist_ok=True)
    # Written beside the target, then renamed: readers never see half a file.
    fd, tmp = tempfile.mkstemp(dir=str(path.parent), prefix=".tmp-", suffix=".json")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(text)
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def load(db: Session, section: str) -> tuple[Optional[dict], Optional[str]]:
    """(saved answers, when they were saved), or (None, None)."""
    entry = _read(db).get(section) or {}
    value, saved_at = entry.get("value"), entry.get("saved_at")
    if not isinstance(value, dict):
        return None, None
    try:
        return _clean(section, value), saved_at if isinstance(saved_at, str) else None
    except ValidationError:
        return None, None


def load_all(db: Session) -> dict:
    loaded = {s: load(db, s) for s in SECTIONS}
    return {
        **{s: value for s, (value, _) in loaded.items()},
        "updated_at": max((at for _, at in loaded.values() if at), default=None),
    }


def save(db: Session, section: str, body: bytes) -> dict:
    """Check and store one section. Raises pydantic's ValidationError."""
    value = _clean(section, body)
    now = datetime.datetime.now(datetime.timezone.utc).replace(microsecond=0, tzinfo=None).isoformat()
    with _LOCK:
        sections = _read(db)
        sections[section] = {"value": value, "saved_at": now}
        _write(db, sections)
    return load_all(db)


# ─── What the pages turn their answers into ──────────────────────────────

def retirement_args(form: dict) -> dict:
    """The query the Retirement page builds from its form
    (frontend/src/components/RetirementProjection.jsx)."""
    form = {k: v for k, v in form.items() if v not in ("", None)}
    you = form.get("current_age", 35)
    age = {"you": you, "spouse": form.get("spouse_age", you)}
    pension = form.get("pension_salary_basis", 0) * form.get("pension_pct", 60) / 100
    args = {
        **form,
        "current_age": you,
        "pension_annual": float(math.floor(pension + 0.5)),
        "pension_holder_age": age[form.get("pension_holder", "you")],
        "ss_holder_age": age[form.get("ss_holder", "you")],
        "ss2_holder_age": age[form.get("ss2_holder", "spouse")],
        "one_time_expenses_json": json.dumps(form.get("one_time_expenses", [])),
        "step_events_json": json.dumps(form.get("step_events", [])),
    }
    for key in ("pension_salary_basis", "pension_pct", "pension_holder", "ss_holder", "ss2_holder",
                "one_time_expenses", "step_events"):
        args.pop(key, None)
    return args


def has_stored_terms(loan: dict) -> bool:
    """hasStoredTerms in frontend/src/pages/Loans.jsx: a hand-entered loan
    whose own rate and payment win over anything typed on the page."""
    return (loan["source"] == "liability" and loan["interest_rate"] is not None
            and loan["monthly_payment"] is not None)


def summary_overrides(overrides: dict, loans: list[dict]) -> dict:
    """summaryOverrides in frontend/src/components/LoansSummary.jsx."""
    return {
        loan["id"]: {"rate": o["rate"], "payment": o["payment"]}
        for loan in loans
        if (o := overrides.get(loan["id"])) and not loan["has_mortgage_detail"] and not has_stored_terms(loan)
        and o.get("rate") is not None and (o.get("payment") or 0) > 0
    }
