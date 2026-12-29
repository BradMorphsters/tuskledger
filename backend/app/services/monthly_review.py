"""Month-end review: what in a month needs a look, and how the month went.

A weekly digest tells you what happened; this is the once-a-month close. It
gathers the things worth a human decision into one list, each with a stable id
so the page can tick it off:

  uncategorized   transactions the bank left in the catch-all category
  duplicates      the same amount at the same merchant within a few days
  large           a charge well above what that merchant usually costs
  new_merchants   first-ever charges over a small floor
  price_changes   a recurring bill that cost more than its usual amount
  over_budget     budget lines the month finished (or is running) over

and adds the month's totals against the month before and the half-year
average. Reads only. Which items are ticked off, and which months are signed
off, live in plan_inputs ("monthly_review").

The thresholds for large charges, new merchants and price changes are the
Weekly Digest's own, so the two pages never disagree about what is notable.
"""
from __future__ import annotations

import datetime
from collections import defaultdict
from typing import Optional

from sqlalchemy.orm import Session

from app.models import Budget, NetWorthSnapshot, Transaction
from app.services import weekly_digest as wd
from app.services.budget_carry import latest_budget_before
from app.services.budget_health import BUSINESS_CATEGORY
from app.services.categories import canonical_category
from app.services.merchant_normalizer import normalize as normalize_merchant, same_merchant_key
from app.services.transaction_view import expand

CATCH_ALL = {"Miscellaneous", "Uncategorized"}
DUPLICATE_WINDOW_DAYS = 3
DUPLICATE_MIN_AMOUNT = 5.0
AVERAGE_MONTHS = 6
MOVER_MIN_CHANGE = 50.0
MAX_ITEMS = 50
TOP_N = 5


def month_bounds(year: int, month: int) -> tuple[datetime.date, datetime.date]:
    start = datetime.date(year, month, 1)
    nxt = datetime.date(year + (month == 12), month % 12 + 1, 1)
    return start, nxt - datetime.timedelta(days=1)


def shift_month(year: int, month: int, by: int) -> tuple[int, int]:
    index = year * 12 + (month - 1) + by
    return index // 12, index % 12 + 1


def default_month(today: datetime.date) -> tuple[int, int]:
    """The month to close: the one that just ended."""
    return shift_month(today.year, today.month, -1)


def _merchant(t: Transaction) -> str:
    raw = (t.merchant_name or t.name or "Unknown").strip()
    return normalize_merchant(raw) or raw


def _row(t: Transaction) -> dict:
    return {
        "transaction_id": t.id, "date": t.date.isoformat(), "merchant": _merchant(t),
        "amount": round(t.amount, 2), "category": t.custom_category or t.category or "Uncategorized",
        "account_id": t.account_id,
    }


def _uncategorized(txns: list[Transaction]) -> list[dict]:
    out = []
    for t in txns:
        if t.custom_category or t.splits or t.amount <= 0:
            continue                       # the owner chose it, or it is money in
        if t.category is None or canonical_category(t.category) in CATCH_ALL:
            out.append({"id": f"uncat:{t.id}", **_row(t)})
    return sorted(out, key=lambda r: -r["amount"])


def _duplicates(txns: list[Transaction]) -> list[dict]:
    """Pairs of charges for the same amount at the same merchant, on the same
    account, within a few days. Small amounts (coffee, transit) repeat
    honestly and are left alone."""
    groups: dict[tuple, list[Transaction]] = defaultdict(list)
    for t in txns:
        if t.amount >= DUPLICATE_MIN_AMOUNT and not t.pending:
            groups[(t.account_id, _merchant(t).lower(), round(t.amount, 2))].append(t)
    out = []
    for rows in groups.values():
        rows.sort(key=lambda t: (t.date, t.id))
        for first, second in zip(rows, rows[1:]):
            if (second.date - first.date).days <= DUPLICATE_WINDOW_DAYS:
                out.append({
                    "id": f"dup:{first.id}-{second.id}", **_row(second),
                    "other_transaction_id": first.id, "other_date": first.date.isoformat(),
                })
    return sorted(out, key=lambda r: -r["amount"])


def _large(db: Session, txns: list[Transaction], start: datetime.date) -> list[dict]:
    """The Weekly Digest's rule, with the transaction attached."""
    cutoff = start - datetime.timedelta(days=wd._LARGE_TXN_LOOKBACK_DAYS)
    history: dict[str, list[float]] = defaultdict(list)
    for amount, merchant_name, name in (
        db.query(Transaction.amount, Transaction.merchant_name, Transaction.name)
        .filter(Transaction.amount > 0, Transaction.date < start, Transaction.date >= cutoff,
                Transaction.is_transfer.is_(False))
        .all()
    ):
        key = same_merchant_key(merchant_name or name)
        if key:
            history[key].append(amount)
    out = []
    for t in txns:
        if t.amount <= 0:
            continue
        typical = wd.is_large(t.amount, history.get(same_merchant_key(_merchant(t))))
        if typical is not None:
            out.append({"id": f"large:{t.id}", **_row(t), "typical_amount": round(typical, 2)})
    return sorted(out, key=lambda r: -r["amount"])


def _over_budget(db: Session, year: int, month: int, spent_by_category: dict[str, float]) -> Optional[dict]:
    budget = db.query(Budget).filter_by(month=month, year=year).first()
    carried = False
    if budget is None:
        budget = latest_budget_before(db, month, year)
        carried = budget is not None
    if budget is None:
        return None
    lines = []
    for c in budget.categories:
        limit = float(c.limit_amount or 0)
        if c.category == BUSINESS_CATEGORY or limit <= 0:
            continue
        spent = max(spent_by_category.get(c.category, 0.0), 0.0)
        lines.append({"id": f"budget:{c.category}", "category": c.category, "limit": round(limit, 2),
                      "spent": round(spent, 2), "over_by": round(spent - limit, 2)})
    total_limit = sum(x["limit"] for x in lines)
    total_spent = sum(x["spent"] for x in lines)
    return {
        "carried_from": f"{budget.year:04d}-{budget.month:02d}" if carried else None,
        "total_limit": round(total_limit, 2), "total_spent": round(total_spent, 2),
        "line_count": len(lines),
        "over": sorted((x for x in lines if x["over_by"] > 0.005), key=lambda x: -x["over_by"]),
    }


def _personal_spend_by_category(txns: list[Transaction]) -> dict[str, float]:
    """As the Budgets page counts it: refunds net against their category and
    business-tagged lines are left out."""
    out: dict[str, float] = defaultdict(float)
    for line in expand(txns):
        if (line.amount <= 0 and not line.is_refund) or line.business_id is not None:
            continue
        out[line.category] += line.amount
    return dict(out)


def _net_worth(db: Session, start: datetime.date, end: datetime.date) -> Optional[dict]:
    """Change from the last snapshot before the month to the last one in it."""
    before = (db.query(NetWorthSnapshot).filter(NetWorthSnapshot.date < start)
              .order_by(NetWorthSnapshot.date.desc()).first())
    after = (db.query(NetWorthSnapshot).filter(NetWorthSnapshot.date >= start, NetWorthSnapshot.date <= end)
             .order_by(NetWorthSnapshot.date.desc()).first())
    if before is None or after is None:
        return None
    return {"start": round(before.net_worth, 2), "end": round(after.net_worth, 2),
            "change": round(after.net_worth - before.net_worth, 2), "as_of": after.date.isoformat()}


def _totals(txns: list[Transaction]) -> dict:
    spending, income = wd._spend_and_income(txns)
    net = round(income - spending, 2)
    return {"income": income, "spending": spending, "net": net,
            "savings_rate": round(net / income, 4) if income > 0 else None}


def compute_monthly_review(
    db: Session, year: int, month: int, today: Optional[datetime.date] = None,
    saved: Optional[dict] = None,
) -> dict:
    today = today or datetime.date.today()
    start, end = month_bounds(year, month)
    in_progress = end >= today
    through = min(end, today)
    key = f"{year:04d}-{month:02d}"

    txns = wd._week_txns(db, start, through)
    spend_by_category = wd._spend_by_category(txns)
    totals = _totals(txns)

    # The months before, for "is this normal?".
    history = []
    for back in range(1, AVERAGE_MONTHS + 1):
        y, m = shift_month(year, month, -back)
        s, e = month_bounds(y, m)
        rows = wd._week_txns(db, s, e)
        if rows:
            history.append({"month": f"{y:04d}-{m:02d}", **_totals(rows), "by_category": wd._spend_by_category(rows)})
    previous = next((h for h in history if h["month"] == "%04d-%02d" % shift_month(year, month, -1)), None)
    average = None
    if history:
        n = len(history)
        average = {"months": n, "income": round(sum(h["income"] for h in history) / n, 2),
                   "spending": round(sum(h["spending"] for h in history) / n, 2)}

    movers = []
    if history and not in_progress:
        n = len(history)
        for category in set(spend_by_category) | {c for h in history for c in h["by_category"]}:
            usual = sum(h["by_category"].get(category, 0.0) for h in history) / n
            now = spend_by_category.get(category, 0.0)
            if abs(now - usual) >= MOVER_MIN_CHANGE:
                movers.append({"category": category, "amount": round(now, 2), "usual": round(usual, 2),
                               "change": round(now - usual, 2)})
        movers.sort(key=lambda r: -abs(r["change"]))

    notable = wd._notable(db, start, through)
    checks = {
        "uncategorized": _uncategorized(txns),
        "duplicates": _duplicates(txns),
        "large": _large(db, txns, start),
        "new_merchants": [{"id": f"new:{r['merchant']}"[:80], **r} for r in notable["new_merchants"]],
        "price_changes": [{"id": f"price:{r['merchant']}"[:80], **r} for r in notable["price_hikes"]],
    }
    budget = _over_budget(db, year, month, _personal_spend_by_category(txns))
    checks["over_budget"] = budget["over"] if budget else []

    saved = saved or {}
    dismissed = set((saved.get("dismissed") or {}).get(key) or [])
    counts = {name: len(items) for name, items in checks.items()}
    open_counts = {name: sum(1 for i in items if i["id"] not in dismissed) for name, items in checks.items()}
    biggest = sorted((t for t in txns if t.amount > 0), key=lambda t: -t.amount)[:TOP_N]

    return {
        "month": key,
        "start": start.isoformat(), "end": end.isoformat(), "through": through.isoformat(),
        "in_progress": in_progress,
        "transaction_count": len(txns),
        "totals": totals,
        "previous": {k: previous[k] for k in ("month", "income", "spending", "net")} if previous else None,
        "average": average,
        "movers": movers[:TOP_N],
        "top_categories": [
            {"category": c, "amount": round(a, 2)}
            for c, a in sorted(spend_by_category.items(), key=lambda kv: -kv[1])[:TOP_N] if a > 0
        ],
        "biggest": [_row(t) for t in biggest],
        "net_worth": _net_worth(db, start, through),
        "budget": {k: v for k, v in budget.items() if k != "over"} if budget else None,
        "checks": {name: items[:MAX_ITEMS] for name, items in checks.items()},
        "counts": counts,
        "open_counts": open_counts,
        "open_total": sum(open_counts.values()),
        "dismissed": sorted(dismissed),
        "reviewed_at": (saved.get("reviewed") or {}).get(key),
    }
