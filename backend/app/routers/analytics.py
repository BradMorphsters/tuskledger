"""Analytics routes — rules, recurring detection, merchant insights, reports, export."""
from __future__ import annotations

import calendar
import csv
import io
import json
import re
from collections import defaultdict
from datetime import date, datetime, timedelta
from typing import List, Optional
from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.responses import StreamingResponse
from sqlalchemy.orm import Session
from sqlalchemy import func
from app.config import settings
from app.database import _is_demo_request, get_db
from app.models import (
    Account, CategoryRule, CreditCardDetail, ManualAsset,
    MortgageDetail, Transaction, NetWorthSnapshot,
)
from app.schemas.schemas import InsightCard, InsightsResponse, RuleApplyResult
from app.services.categories import STANDARD_CATEGORIES, CATEGORY_ICONS, map_plaid_category
from app.services.insights_narrative import (
    build_insights_bundle, build_user_prompt, describe, SYSTEM_PROMPT,
)
from app.services.llm_ollama import LLMUnavailable
from app.services.merchant_normalizer import normalize as normalize_merchant, same_merchant_key
from app.services.tax import HSA_LIMITS, hsa_limit
from app.services.transaction_view import expand
from app.services.budget_health import budget_adherence
from app.services.safe_to_spend import compute_safe_to_spend
from app.services.weekly_digest import compute_weekly_digest
from app.utils import month_end_exclusive, month_start, shift_month, utcnow

router = APIRouter(prefix="/api/analytics", tags=["analytics"])


# ─── Category Rules ────────────────────────────────────────────
@router.get("/rules")
def list_rules(db: Session = Depends(get_db)):
    rules = db.query(CategoryRule).order_by(CategoryRule.pattern).all()
    return [{"id": r.id, "pattern": r.pattern, "category": r.category} for r in rules]


@router.post("/rules")
def create_rule(body: dict, db: Session = Depends(get_db)):
    pattern = body.get("pattern", "").strip().lower()
    category = body.get("category", "").strip()
    if not pattern or not category:
        raise HTTPException(400, "pattern and category are required")

    existing = db.query(CategoryRule).filter_by(pattern=pattern).first()
    if existing:
        existing.category = category
    else:
        db.add(CategoryRule(pattern=pattern, category=category))
    db.commit()

    # Retroactively apply this rule to existing transactions
    applied = apply_rule_to_existing(db, pattern, category)
    return {"status": "ok", "pattern": pattern, "category": category, "retroactively_applied": applied}


# ─── Transfer rules ──────────────────────────────────────────
# Payee patterns the user has declared to be transfers. See
# models/transfer_rule.py for why these exist alongside the detector.

@router.get("/transfer-rules")
def list_transfer_rules(db: Session = Depends(get_db)):
    from app.models import TransferRule
    rules = db.query(TransferRule).order_by(TransferRule.pattern).all()
    return [{"id": r.id, "pattern": r.pattern} for r in rules]


@router.post("/transfer-rules")
def create_transfer_rule(body: dict, db: Session = Depends(get_db)):
    """Create (or no-op on duplicate) and apply to history immediately.
    Returns how many existing rows were flagged."""
    from app.models import TransferRule
    from app.services.transfer_detector import apply_transfer_rule
    pattern = (body.get("pattern") or "").strip().lower()
    if len(pattern) < 3:
        raise HTTPException(400, "pattern must be at least 3 characters")
    rule = db.query(TransferRule).filter_by(pattern=pattern).first()
    if not rule:
        rule = TransferRule(pattern=pattern)
        db.add(rule)
        db.commit()
        db.refresh(rule)
    flagged = apply_transfer_rule(db, pattern)
    return {"id": rule.id, "pattern": pattern, "retroactively_flagged": flagged}


@router.delete("/transfer-rules/{rule_id}")
def delete_transfer_rule(rule_id: int, db: Session = Depends(get_db)):
    """Delete the rule. Rows it already flagged stay flagged — un-flag them
    on the Transactions page (or re-run the detector with reset=true)."""
    from app.models import TransferRule
    rule = db.query(TransferRule).filter_by(id=rule_id).first()
    if not rule:
        raise HTTPException(404, "Rule not found")
    db.delete(rule)
    db.commit()
    return {"status": "deleted"}


@router.get("/transfer-rules/preview")
def preview_transfer_rule(
    pattern: str = Query(..., min_length=3, max_length=128),
    exclude_id: Optional[int] = Query(None),
    db: Session = Depends(get_db),
):
    """How many not-yet-flagged rows would `pattern` mark as transfers?"""
    pat = pattern.strip().lower()
    rows = db.query(
        Transaction.id, Transaction.date, Transaction.amount,
        Transaction.merchant_name, Transaction.name, Transaction.is_transfer,
    ).all()
    cands = []
    already = 0
    for r in rows:
        if exclude_id is not None and r.id == exclude_id:
            continue
        if pat not in ((r.merchant_name or "") + " " + (r.name or "")).lower():
            continue
        if r.is_transfer:
            already += 1
            continue
        cands.append({"id": r.id, "date": r.date.isoformat() if r.date else None, "amount": r.amount,
                      "display_name": normalize_merchant(r.merchant_name or r.name) or r.name})
    cands.sort(key=lambda c: c["date"] or "", reverse=True)
    return {"pattern": pat, "candidates": cands, "already_transfers": already,
            "total_amount": round(sum(c["amount"] for c in cands), 2), "sample": cands[:5]}


@router.get("/rules/preview")
def preview_rule(
    pattern: str = Query(..., min_length=2, max_length=128),
    category: str = Query(..., min_length=1, max_length=128),
    exclude_id: Optional[int] = Query(None, description="The row the user just fixed; left out of the counts."),
    db: Session = Depends(get_db),
):
    """What would `pattern → category` touch, across ALL history?

    Backs the "you just recategorized X — apply to the rest?" suggestion.
    The old suggestion only looked at rows loaded on the current page, so
    a merchant with two years of history got a count of 3 and the rest
    stayed wrong. Two numbers come back because two different actions hang
    off the card:

      - `candidates` — every row matching the pattern whose *effective*
        category (custom_category or category) is not already `category`.
        "Apply to N past" PATCHes exactly these ids, and carries each
        row's prior custom_category so the action can be undone.
      - `rule_would_update` — how many rows a saved rule would change,
        using the rule engine's own (more conservative) semantics: it
        never overrides a different hand-set custom_category.

    Matching is the rule engine's: case-insensitive substring of
    merchant_name + " " + name.
    """
    pat = pattern.strip().lower()
    rows = db.query(
        Transaction.id, Transaction.date, Transaction.amount,
        Transaction.merchant_name, Transaction.name,
        Transaction.category, Transaction.custom_category,
    ).all()

    candidates: list[dict] = []
    rule_would_update = 0
    already = 0
    for r in rows:
        if exclude_id is not None and r.id == exclude_id:
            continue
        hay = ((r.merchant_name or "") + " " + (r.name or "")).lower()
        if pat not in hay:
            continue
        effective = r.custom_category or r.category
        if r.custom_category is None or r.custom_category == category:
            if effective != category:
                rule_would_update += 1
        if effective == category:
            already += 1
            continue
        candidates.append({
            "id": r.id,
            "date": r.date.isoformat() if r.date else None,
            "amount": r.amount,
            "display_name": normalize_merchant(r.merchant_name or r.name) or r.name,
            "current_category": effective,
            "prior_custom_category": r.custom_category,   # None → "no override"
        })

    candidates.sort(key=lambda c: c["date"] or "", reverse=True)
    return {
        "pattern": pat,
        "category": category,
        "matched": len(candidates) + already,
        "already_correct": already,
        "candidates": candidates,
        "rule_would_update": rule_would_update,
        "sample": candidates[:5],
    }


@router.delete("/rules/{rule_id}")
def delete_rule(rule_id: int, db: Session = Depends(get_db)):
    rule = db.query(CategoryRule).filter_by(id=rule_id).first()
    if not rule:
        raise HTTPException(404, "Rule not found")
    db.delete(rule)
    db.commit()
    return {"status": "deleted"}


@router.post("/rules/{rule_id}/apply")
def apply_category_rule(rule_id: int, db: Session = Depends(get_db)):
    """
    Retroactively apply a category rule to all matching transactions.

    Match logic: pattern substring in (merchant_name + " " + name).lower()
    - If custom_category is null OR equals the rule's category, update it
    - If custom_category is already set to a DIFFERENT category, skip (don't overwrite)

    Returns count of matched and actually updated transactions.
    """
    rule = db.query(CategoryRule).filter_by(id=rule_id).first()
    if not rule:
        raise HTTPException(404, "Rule not found")

    # Find all matching transactions
    all_txns = db.query(Transaction).all()
    update_ids = []

    pattern_lower = rule.pattern.lower()
    for txn in all_txns:
        search_text = (
            ((txn.merchant_name or "") + " " + (txn.name or "")).lower()
        )
        if pattern_lower in search_text:
            # This transaction matches the pattern
            if txn.custom_category is None or txn.custom_category == rule.category:
                # Safe to update: either uncategorized or already this category
                update_ids.append(txn.id)

    # Single SQL update for all matched transactions.
    # updated_at must be set explicitly: bulk UPDATEs bypass the ORM's
    # onupdate hook, and the mobile incremental sync filters on updated_at —
    # without this, rule-applied changes never reach the phone.
    updated_count = 0
    if update_ids:
        updated_count = (
            db.query(Transaction)
            .filter(Transaction.id.in_(update_ids))
            .update(
                {
                    "custom_category": rule.category,
                    "updated_at": utcnow(),
                },
                synchronize_session="fetch",
            )
        )
        db.commit()

    return RuleApplyResult(
        rule_id=rule_id,
        pattern=rule.pattern,
        category=rule.category,
        matched=len(update_ids),
        updated=updated_count,
    )



def apply_rule_to_existing(db: Session, pattern: str, category: str) -> int:
    """Apply a category rule to all existing transactions matching the pattern.

    Matching (substring in lowercased merchant+name) stays in Python to keep
    semantics identical to apply_all_rules, but we only fetch the three
    columns needed instead of hydrating full ORM objects, and write back
    with one bulk UPDATE instead of N dirty-row flushes. updated_at is set
    explicitly because bulk UPDATEs bypass the ORM onupdate hook (the
    mobile incremental sync depends on it).
    """
    rows = (
        db.query(Transaction.id, Transaction.merchant_name, Transaction.name)
        .filter(Transaction.custom_category.is_(None))
        .all()
    )
    match_ids = [
        r.id
        for r in rows
        if pattern in ((r.merchant_name or "") + " " + (r.name or "")).lower()
    ]
    if match_ids:
        db.query(Transaction).filter(Transaction.id.in_(match_ids)).update(
            {"custom_category": category, "updated_at": utcnow()},
            synchronize_session=False,
        )
    db.commit()
    return len(match_ids)


def apply_all_rules(db: Session, transaction: Transaction):
    """Apply all category rules to a single transaction. Called during sync."""
    if transaction.custom_category:
        return  # User already set a custom category
    rules = db.query(CategoryRule).all()
    search_text = ((transaction.merchant_name or "") + " " + (transaction.name or "")).lower()
    for rule in rules:
        if rule.pattern in search_text:
            transaction.custom_category = rule.category
            break


# ─── Recurring Transactions / Subscriptions ─────────────────
# Recurring detection now lives in ONE place — app/services/recurring.py —
# after audit Passes 1-3 kept finding drift between the five inline copies
# this file used to carry. These aliases keep the public names (tests and
# older callers import them from here) pointing at the canonical versions.
from app.services.recurring import (  # noqa: E402
    FREQUENCY_BANDS,
    classify_frequency as _classify_frequency,
    detect_streams,
)


def _classify_kind(merchant: str, median_amount: float, frequency: str, category: str | None) -> str:
    """Rough label to help the UI sort: subscription vs bill vs income vs other."""
    name = (merchant or "").lower()
    cat = (category or "").lower()
    # Known subscription keywords
    sub_keywords = (
        "netflix", "spotify", "hulu", "disney", "apple", "adobe", "notion",
        "figma", "github", "dropbox", "onedrive", "youtube", "prime", "hbo",
        "paramount", "peacock", "audible", "chatgpt", "nyt", "substack",
    )
    bill_keywords = ("electric", "gas", "water", "sewer", "utility", "comcast", "xfinity",
                     "verizon", "at&t", "att", "t-mobile", "insurance", "rent", "mortgage")
    if any(k in name for k in sub_keywords):
        return "subscription"
    if any(k in name for k in bill_keywords) or "utilit" in cat or "bill" in cat:
        return "bill"
    if frequency in ("weekly", "bi-weekly") and median_amount < 50:
        return "subscription"
    if frequency == "monthly" and median_amount < 50:
        return "subscription"
    return "bill" if frequency == "monthly" else "other"


# Consolidation done (audit Pass 5): the five inline detector copies this file
# carried now route through app/services/recurring.detect_streams. Remaining
# TODO from the old note: migrate the inline month-range closures (~lines 721
# and 1047) to app.utils shift_month / month_start / month_end_exclusive.
@router.get("/recurring")
def detect_recurring(db: Session = Depends(get_db)):
    """Detect recurring transactions by finding merchants with regular intervals.

    In addition to the basic cadence/amount heuristics, each recurring entry
    is enriched with:
      - kind: "subscription" / "bill" / "other" (for UI grouping)
      - latest_amount and latest_vs_median_pct (for anomaly highlighting)
      - is_overdue (next_expected has passed by more than one cadence gap)
      - is_anomalous (latest charge > median by > 25%)
    """
    today = date.today()
    cutoff = today - timedelta(days=365)  # wider window so annual patterns surface
    # Pull both outflows and inflows — the variance check below treats them
    # differently (income is naturally lumpier). Including inflows lets
    # paychecks appear as recurring sources in the UI and feed the forecast.
    txns = (
        db.query(Transaction)
        .filter(
            Transaction.date >= cutoff,
            Transaction.is_transfer.is_(False),
        )
        .order_by(Transaction.date)
        .all()
    )

    # Detection is the canonical services/recurring pipeline; grouping is by
    # NORMALIZED merchant so different raw descriptions for the same logical
    # merchant ('WITHDRAWAL WF HOME MTG TYPE:...' vs 'Wf Home Mtg Pay Id:...')
    # collapse together — without this the mortgage fragments into sub-groups
    # too small to trip the cadence detection.
    def _norm_key(t):
        raw = (t.merchant_name or t.name or "Unknown").strip()
        return normalize_merchant(raw) or raw

    recurring = []
    from app.services.pay_schedule import income_projection
    paychecks = income_projection(db, today, today + timedelta(days=120))
    for stream in detect_streams(txns, merchant_key=_norm_key):
        merchant = stream.merchant
        txn_list = stream.txns
        sorted_txns = txn_list
        amounts = [t.amount for t in sorted_txns]
        is_income = stream.is_income
        median_amount = stream.median_amount
        median_interval = stream.median_interval
        frequency = stream.frequency
        active_months = list(stream.active_months)
        is_seasonal = stream.is_seasonal
        annual_multiplier = stream.annual_multiplier

        last_date = stream.last_date
        # Next-expected logic: for non-seasonal, simple last_date + interval.
        # For seasonal, if the projected next date falls in an inactive
        # month, push to the 1st of the earliest active month that follows.
        candidate = last_date + timedelta(days=int(median_interval))
        earner = paychecks.earner_for(stream)
        if earner is not None:
            # A paycheck: the household pay model owns its schedule (the
            # user's corrections included), so the Recurring page and the
            # Paychecks page never disagree about the next payday.
            frequency = earner["frequency"]
            if earner["next_payday"]:
                candidate = date.fromisoformat(earner["next_payday"])
        elif stream.schedule is not None:
            # Fitted pay calendar (income): the real next payday — semi-monthly
            # stays on its days, weekend/holiday paydays move earlier.
            projected = stream.next_dates(today, today + timedelta(days=400))
            if projected:
                candidate = projected[0]
        if is_seasonal and candidate.month not in active_months:
            # Find the next active month after `today`.
            cur = max(today, candidate)
            for _ in range(13):
                if cur.month in active_months:
                    break
                # Step to the 1st of next month.
                if cur.month == 12:
                    cur = date(cur.year + 1, 1, 1)
                else:
                    cur = date(cur.year, cur.month + 1, 1)
            next_date = cur
        else:
            next_date = candidate

        latest_amount = abs(amounts[-1])
        latest_delta_pct = round(((latest_amount - median_amount) / median_amount) * 100, 1)
        # Anomaly only meaningful for outflows. For income, a high paycheck
        # (bonus / overtime week) isn't a problem — flagging it would be noise.
        is_anomalous = (not is_income) and latest_delta_pct > 25.0
        # Overdue check: skip for seasonal merchants when today is in their
        # off-season — the absence of a charge is expected, not a missed bill.
        # Also skip for income (an unfreq paycheck means PTO / changed jobs;
        # surfacing that as 'overdue' adds anxiety, not value).
        if is_income or (is_seasonal and today.month not in active_months):
            is_overdue = False
        else:
            is_overdue = (today - last_date).days > int(median_interval * 1.25)

        category = sorted_txns[-1].custom_category or sorted_txns[-1].category or "Uncategorized"
        if is_income:
            kind = "salary" if frequency in ("weekly", "bi-weekly", "four-weekly", "semi-monthly", "monthly") else "income"
        else:
            kind = _classify_kind(merchant, median_amount, frequency, category)

        recurring.append({
            "merchant": merchant,
            "frequency": frequency,
            "kind": kind,
            "is_income": is_income,
            "avg_amount": round(median_amount, 2),
            "latest_amount": round(latest_amount, 2),
            "latest_vs_median_pct": latest_delta_pct,
            "is_anomalous": is_anomalous,
            "is_overdue": is_overdue,
            "is_seasonal": is_seasonal,
            "active_months": active_months,
            "occurrences": len(txn_list),
            "last_date": last_date.isoformat(),
            "next_expected": next_date.isoformat(),
            "category": category,
            "icon": CATEGORY_ICONS.get(category, "📦"),
            "annual_cost": round(median_amount * annual_multiplier, 2),
            "_earner": earner["key"] if earner else None,
        })

    # One row per paycheck: a bank re-wording an employer's memo leaves an
    # old fragment under a different merchant label. The household pay
    # model already merged them, so keep only the fullest row per earner.
    best_by_earner: dict = {}
    for r in recurring:
        k = r["_earner"]
        if k and (k not in best_by_earner or r["occurrences"] > best_by_earner[k]["occurrences"]):
            best_by_earner[k] = r
    recurring = [r for r in recurring if not r["_earner"] or best_by_earner[r["_earner"]] is r]
    for r in recurring:
        r.pop("_earner", None)

    # ── Apply user-defined subscription rule overrides ──
    # Two kinds of override:
    #   force_subscription     — flip kind to 'subscription' even if
    #     the auto-detector classified it as something else (e.g. a
    #     gas station hitting the same monthly amount that the
    #     classifier called 'bill').
    #   force_not_subscription — flip kind away from 'subscription' so
    #     the merchant stops showing up in the subscriptions count
    #     and annual-cost total.
    # We also synthesize entries for merchants with only ONE charge
    # so far when they match a force_subscription rule — important for
    # brand-new SaaS signups the user wants to track from day one.
    from app.models import SubscriptionRule
    from app.models.subscription_rule import KIND_FORCE_SUB, KIND_FORCE_NOT_SUB
    sub_rules = db.query(SubscriptionRule).order_by(SubscriptionRule.priority).all()

    def _matches_rules(merchant_text: str, kind_filter: str) -> bool:
        text = merchant_text.lower()
        for r in sub_rules:
            if r.kind == kind_filter and r.pattern.lower() in text:
                return True
        return False

    # Apply overrides to existing entries.
    for r in recurring:
        text = r["merchant"].lower()
        if _matches_rules(text, KIND_FORCE_NOT_SUB):
            if r["kind"] == "subscription":
                r["kind"] = "other"
                r["forced_not_subscription"] = True
        elif _matches_rules(text, KIND_FORCE_SUB):
            if r["kind"] != "subscription":
                r["kind"] = "subscription"
                r["forced_subscription"] = True

    # Synthesize entries for force_subscription merchants that don't
    # show up yet (only 1 occurrence). Search the past 365 days for
    # any transaction whose normalized merchant matches a
    # force_subscription rule but isn't already in the list.
    existing_merchants = {r["merchant"] for r in recurring}
    sub_only_rules = [r for r in sub_rules if r.kind == KIND_FORCE_SUB]
    if sub_only_rules:
        # Grouped here (not reused from the detector) because the detector
        # drops merchants with a single charge — exactly the ones this pass
        # exists for. The grouping map was lost in the Pass 5 consolidation,
        # which made this branch raise NameError (HTTP 500 on the Recurring
        # page) for anyone with a "force subscription" rule.
        merchant_txns: dict[str, list] = defaultdict(list)
        for t in txns:
            merchant_txns[_norm_key(t)].append(t)
        for merchant_key, txn_list in merchant_txns.items():
            if merchant_key in existing_merchants:
                continue
            if not _matches_rules(merchant_key.lower(), KIND_FORCE_SUB):
                continue
            # Use the most recent occurrence as the seed.
            sorted_t = sorted(txn_list, key=lambda x: x.date)
            latest = sorted_t[-1]
            if latest.amount <= 0:
                continue  # income shouldn't get force-flagged as subscription
            # Project the next charge a month out as a default — user
            # can drag it on the calendar to refine.
            next_date = latest.date + timedelta(days=30)
            recurring.append({
                "merchant": merchant_key,
                "frequency": "monthly",
                "kind": "subscription",
                "is_income": False,
                "avg_amount": round(latest.amount, 2),
                "latest_amount": round(latest.amount, 2),
                "latest_vs_median_pct": 0.0,
                "is_anomalous": False,
                "is_overdue": False,
                "is_seasonal": False,
                "active_months": [],
                "occurrences": len(txn_list),
                "last_date": latest.date.isoformat(),
                "next_expected": next_date.isoformat(),
                "category": latest.custom_category or latest.category or "Subscriptions",
                "icon": CATEGORY_ICONS.get(latest.category or "Subscriptions", "📦"),
                "annual_cost": round(latest.amount * 12, 2),
                "forced_subscription": True,
            })

    recurring.sort(key=lambda x: x["annual_cost"], reverse=True)
    # Totals separate income from outflows so the headline "monthly recurring
    # cost" stays a real cost, not net of paychecks.
    outflows = [r for r in recurring if not r.get("is_income")]
    incomes = [r for r in recurring if r.get("is_income")]
    total_annual = sum(r["annual_cost"] for r in outflows)
    total_monthly = round(total_annual / 12, 2)
    income_annual = sum(r["annual_cost"] for r in incomes)
    subs_annual = sum(r["annual_cost"] for r in outflows if r["kind"] == "subscription")
    anomaly_count = sum(1 for r in outflows if r["is_anomalous"])
    overdue_count = sum(1 for r in outflows if r["is_overdue"])

    return {
        "recurring": recurring,
        "total_annual_cost": round(total_annual, 2),
        "total_monthly_cost": total_monthly,
        "total_annual_income": round(income_annual, 2),
        "total_monthly_income": round(income_annual / 12, 2),
        "subscription_annual_cost": round(subs_annual, 2),
        "anomaly_count": anomaly_count,
        "overdue_count": overdue_count,
        "count": len(recurring),
        "income_count": len(incomes),
        "outflow_count": len(outflows),
    }


# ─── Merchant Insights ──────────────────────────────────────
@router.get("/merchants")
def merchant_insights(
    months: int = Query(default=6, le=24),
    end_month: Optional[int] = Query(default=None, ge=1, le=12),
    end_year: Optional[int] = Query(default=None),
    db: Session = Depends(get_db),
):
    """Top merchants by total spend, with transaction counts and trends.

    By default the window is the last `months * 30` days ending today.
    Pass BOTH `end_month` and `end_year` to anchor it at a different
    calendar month instead — the Spending & Income page does this when
    its month picker is driving the page, so this card can't contradict
    the rest of the view. Either param alone is ignored.

    The anchored window snaps to whole calendar months: exactly the
    `months` months ending at the anchor. The `* 30`-day approximation
    would land the lower bound mid-month (a 1-month window anchored on
    March would start March 2nd and silently drop March 1st) while the
    UI labels the card with the month's name.
    """
    if end_month is not None and end_year is not None:
        # Exclusive upper bound: the first day after the anchor month.
        end = (
            date(end_year + 1, 1, 1) if end_month == 12
            else date(end_year, end_month + 1, 1)
        )
        # Inclusive lower bound: the first day of the oldest month.
        start_month = end_month - (months - 1)
        start_year = end_year
        while start_month <= 0:
            start_month += 12
            start_year -= 1
        cutoff = date(start_year, start_month, 1)
        date_filters = [Transaction.date >= cutoff, Transaction.date < end]
    else:
        cutoff = date.today() - timedelta(days=months * 30)
        date_filters = [Transaction.date >= cutoff]

    txns = (
        db.query(Transaction)
        .filter(
            *date_filters,
            Transaction.amount > 0,
            Transaction.is_transfer.is_(False),
        )
        .all()
    )

    # Group by the normalized merchant name so raw bank descriptions like
    # 'WITHDRAWAL WF HOME MTG TYPE: AUTO PAY ID: XXXXXX7461 DATA: ACH...'
    # collapse into 'Wells Fargo Mortgage' before aggregation. Without
    # this, the same logical merchant fragments into multiple rows
    # whenever the bank changes its raw description format.
    merchant_data = defaultdict(lambda: {"total": 0.0, "count": 0, "categories": set(), "last_date": None})
    for t in txns:
        raw = (t.merchant_name or t.name or "Unknown").strip()
        key = normalize_merchant(raw) or raw
        d = merchant_data[key]
        d["total"] += t.amount
        d["count"] += 1
        cat = t.custom_category or t.category
        if cat:
            d["categories"].add(cat)
        if d["last_date"] is None or t.date > d["last_date"]:
            d["last_date"] = t.date

    merchants = []
    for name, d in sorted(merchant_data.items(), key=lambda x: x[1]["total"], reverse=True)[:30]:
        cats = list(d["categories"])
        primary_cat = cats[0] if cats else "Uncategorized"
        merchants.append({
            "merchant": name,
            "total": round(d["total"], 2),
            "count": d["count"],
            "avg_transaction": round(d["total"] / d["count"], 2),
            "category": primary_cat,
            "icon": CATEGORY_ICONS.get(primary_cat, "📦"),
            "last_date": d["last_date"].isoformat() if d["last_date"] else None,
        })

    return {"merchants": merchants, "period_months": months}


# ─── Monthly Summary Report ─────────────────────────────────
@router.get("/monthly-report")
def monthly_report(
    month: int = Query(...),
    year: int = Query(...),
    db: Session = Depends(get_db),
):
    """Comprehensive monthly report with MoM comparisons."""
    # Current month
    start = date(year, month, 1)
    if month == 12:
        end = date(year + 1, 1, 1)
    else:
        end = date(year, month + 1, 1)

    # Previous month
    prev_month = month - 1 if month > 1 else 12
    prev_year = year if month > 1 else year - 1
    prev_start = date(prev_year, prev_month, 1)

    cur_txns = db.query(Transaction).filter(
        Transaction.date >= start,
        Transaction.date < end,
        Transaction.is_transfer.is_(False),
    ).all()
    prev_txns = db.query(Transaction).filter(
        Transaction.date >= prev_start,
        Transaction.date < start,
        Transaction.is_transfer.is_(False),
    ).all()

    def summarize(txns):
        spending = sum(t.amount for t in txns if t.amount > 0)
        income = sum(abs(t.amount) for t in txns if t.amount < 0 and not t.is_refund)
        # Category attribution must honor splits: a $100 Costco charge
        # split into $60 Groceries / $40 Household should credit each
        # category, not dump $100 into the parent's original category.
        # Totals above use the parent amount (splits sum to it) so they
        # stay correct; only the per-category breakdown routes through
        # expand().
        by_cat = defaultdict(float)
        for line in expand(txns):
            if line.amount > 0:
                cat = line.category or "Uncategorized"
                by_cat[cat] += line.amount
        top_cats = sorted(by_cat.items(), key=lambda x: x[1], reverse=True)
        top_merchants = defaultdict(float)
        for t in txns:
            if t.amount > 0:
                top_merchants[t.merchant_name or t.name or "Unknown"] += t.amount
        top_merch = sorted(top_merchants.items(), key=lambda x: x[1], reverse=True)[:5]
        return {
            "spending": round(spending, 2),
            "income": round(income, 2),
            "net": round(income - spending, 2),
            "transaction_count": len(txns),
            "top_categories": [{"category": c, "amount": round(a, 2), "icon": CATEGORY_ICONS.get(c, "📦")} for c, a in top_cats[:8]],
            "top_merchants": [{"merchant": m, "amount": round(a, 2)} for m, a in top_merch],
        }

    current = summarize(cur_txns)
    previous = summarize(prev_txns)

    # Calculate changes
    def pct_change(cur, prev):
        if prev == 0:
            return None
        return round(((cur - prev) / prev) * 100, 1)

    # ─── Year-over-year comparison ───────────────────────────
    # Pull the same calendar month from the previous year and compare
    # against current. None when there's no data 12 months back.
    yoy_start = date(year - 1, month, 1)
    yoy_end = date(year, month, 1) if month != 12 else date(year - 1 + 1, 1, 1)
    # Wait: yoy_end should be the start of the next month, in the prior year.
    if month == 12:
        yoy_end = date(year, 1, 1)
    else:
        yoy_end = date(year - 1, month + 1, 1)
    yoy_txns = db.query(Transaction).filter(
        Transaction.date >= yoy_start,
        Transaction.date < yoy_end,
        Transaction.is_transfer.is_(False),
    ).all()
    yoy_summary = summarize(yoy_txns) if yoy_txns else None

    # ─── Category drift — what's notably above its 3-month trailing avg ──
    # Build per-category totals for the last 3 closed months (excluding
    # the current month). Then compare each current-month category to
    # that average; flag anything > 25% above.
    drift_alerts = []
    by_cat_3mo: dict = defaultdict(list)
    for offset in range(1, 4):  # 1, 2, 3 months back from current
        idx_y, idx_m = year, month - offset
        while idx_m <= 0:
            idx_m += 12
            idx_y -= 1
        m_start = date(idx_y, idx_m, 1)
        m_end = date(idx_y + 1, 1, 1) if idx_m == 12 else date(idx_y, idx_m + 1, 1)
        m_txns = db.query(Transaction).filter(
            Transaction.date >= m_start,
            Transaction.date < m_end,
            Transaction.is_transfer.is_(False),
        ).all()
        m_by_cat: dict = defaultdict(float)
        # Split-aware category totals (matches summarize()).
        for line in expand(m_txns):
            if line.amount > 0:
                m_by_cat[line.category or "Uncategorized"] += line.amount
        for cat, amt in m_by_cat.items():
            by_cat_3mo[cat].append(amt)

    # Current-month per-category totals (split-aware)
    cur_by_cat: dict = defaultdict(float)
    for line in expand(cur_txns):
        if line.amount > 0:
            cur_by_cat[line.category or "Uncategorized"] += line.amount

    for cat, cur_amt in cur_by_cat.items():
        history = by_cat_3mo.get(cat, [])
        if not history:
            continue
        avg = sum(history) / len(history)
        if avg <= 0:
            continue
        delta_pct = round(((cur_amt - avg) / avg) * 100, 1)
        if delta_pct > 25:  # significantly above trailing avg
            drift_alerts.append({
                "category": cat,
                "icon": CATEGORY_ICONS.get(cat, "📦"),
                "current_amount": round(cur_amt, 2),
                "trailing_3mo_avg": round(avg, 2),
                "delta_pct": delta_pct,
                "delta_dollars": round(cur_amt - avg, 2),
            })

    drift_alerts.sort(key=lambda x: x["delta_pct"], reverse=True)

    return {
        "month": month,
        "year": year,
        "current": current,
        "previous": previous,
        "yoy": yoy_summary,
        "yoy_changes": {
            "spending": pct_change(current["spending"], yoy_summary["spending"]) if yoy_summary else None,
            "income": pct_change(current["income"], yoy_summary["income"]) if yoy_summary else None,
        } if yoy_summary else None,
        "drift_alerts": drift_alerts,
        "changes": {
            "spending": pct_change(current["spending"], previous["spending"]),
            "income": pct_change(current["income"], previous["income"]),
            "net": pct_change(current["net"], previous["net"]) if previous["net"] != 0 else None,
        },
        "insights": generate_insights(current, previous),
    }


def generate_insights(current, previous):
    """Generate human-readable insights from the report data."""
    insights = []

    if previous["spending"] > 0:
        change = ((current["spending"] - previous["spending"]) / previous["spending"]) * 100
        if change > 10:
            insights.append(f"⚠️ Spending increased {abs(change):.0f}% compared to last month")
        elif change < -10:
            insights.append(f"✅ Spending decreased {abs(change):.0f}% compared to last month")

    if current["net"] > 0:
        insights.append(f"💰 You saved {current['net']:,.2f} this month")
    elif current["net"] < 0:
        insights.append(f"📉 You spent ${abs(current['net']):,.2f} more than you earned")

    if current["top_categories"]:
        top = current["top_categories"][0]
        insights.append(f"🏆 Biggest spending category: {top['icon']} {top['category']} (${top['amount']:,.2f})")

    if current["top_merchants"]:
        top = current["top_merchants"][0]
        insights.append(f"🏪 Top merchant: {top['merchant']} (${top['amount']:,.2f})")

    return insights


# ─── Category Trends (MoM, YoY, sparkline history) ───────────
@router.get("/category-trends")
def category_trends(
    month: int = Query(...),
    year: int = Query(...),
    months_back: int = Query(default=6, le=24),
    db: Session = Depends(get_db),
):
    """For each category in the selected month, return its current spend, MoM
    change, YoY change, and a list of the prior `months_back` months of spend
    suitable for a small sparkline."""

    # Month math: the canonical app.utils helpers (the inline closures that
    # used to live here were one of several drifted reimplementations).
    cur_start, cur_end = month_start(year, month), month_end_exclusive(year, month)
    prev_y, prev_m = shift_month(year, month, -1)
    yoy_y, yoy_m = shift_month(year, month, -12)
    hist_start_y, hist_start_m = shift_month(year, month, -(months_back - 1))

    earliest = min(month_start(hist_start_y, hist_start_m), month_start(yoy_y, yoy_m))
    latest = max(cur_end, month_end_exclusive(yoy_y, yoy_m))

    txns = db.query(Transaction).filter(
        Transaction.date >= earliest,
        Transaction.date < latest,
        Transaction.is_transfer.is_(False),
    ).all()

    # Split-aware per-(year,month) category totals: each split lands in
    # its own category (line.date is the parent txn's date). Without this
    # a split transaction credits its full amount to the parent category
    # in every trend/sparkline.
    by_yc: dict[tuple[int, int], dict[str, float]] = defaultdict(lambda: defaultdict(float))
    for line in expand(txns):
        if line.amount <= 0:
            continue
        cat = line.category or "Uncategorized"
        by_yc[(line.date.year, line.date.month)][cat] += line.amount

    cur_cats = by_yc.get((year, month), {})

    history_months = []
    for i in range(months_back):
        hy, hm = shift_month(year, month, -(months_back - 1 - i))
        history_months.append((hy, hm))

    result = []
    for cat, cur_amount in sorted(cur_cats.items(), key=lambda x: x[1], reverse=True):
        prev_amount = by_yc.get((prev_y, prev_m), {}).get(cat, 0.0)
        yoy_amount = by_yc.get((yoy_y, yoy_m), {}).get(cat, 0.0)
        history = [round(by_yc.get((hy, hm), {}).get(cat, 0.0), 2) for hy, hm in history_months]
        mom_pct = round(((cur_amount - prev_amount) / prev_amount) * 100, 1) if prev_amount > 0 else None
        yoy_pct = round(((cur_amount - yoy_amount) / yoy_amount) * 100, 1) if yoy_amount > 0 else None
        result.append({
            "category": cat,
            "icon": CATEGORY_ICONS.get(cat, "📦"),
            "amount": round(cur_amount, 2),
            "prev_month_amount": round(prev_amount, 2),
            "mom_pct": mom_pct,
            "yoy_amount": round(yoy_amount, 2),
            "yoy_pct": yoy_pct,
            "history": history,
        })

    return {
        "month": month,
        "year": year,
        "months_back": months_back,
        "history_labels": [f"{hy}-{hm:02d}" for hy, hm in history_months],
        "categories": result,
    }


# ─── Spending Patterns (DOW heatmap, forecast, waterfall, income sources) ───
# Categories that count as "fixed" obligations for the cash-flow waterfall.
# The rest of spending is treated as discretionary/variable.
FIXED_CATEGORIES = {
    "Bills & Utilities",
    "Loan Payments",
    "Subscriptions",
    "Government & Taxes",
    "Home",  # mortgage / rent typically lands here
}


@router.get("/spending-patterns")
def spending_patterns(
    month: Optional[int] = Query(default=None),
    year: Optional[int] = Query(default=None),
    start_date: Optional[date] = Query(default=None),
    end_date: Optional[date] = Query(default=None),
    db: Session = Depends(get_db),
):
    """Day-of-week heatmap, spend forecast, cash-flow waterfall, and
    income source breakdown for the selected window.

    Accepts either `month` + `year` (a single calendar month — the
    original behavior, response unchanged) or `start_date` + `end_date`
    (an arbitrary inclusive range, used by the Spending & Income page's
    multi-month / YTD filters).

    The forecast generalises from "month to date" to "window to date":
    when today falls inside the window we project the elapsed daily
    average across the whole window; otherwise the window is complete
    and the projection is just its actual total. The response key is
    still `days_in_month` — it now means "days in the window" — because
    the UI reads that name.
    """
    if start_date is not None and end_date is not None:
        # Inclusive range → exclusive upper bound for the query.
        start = start_date
        end = end_date + timedelta(days=1)
        range_mode = True
    elif month is not None and year is not None:
        start = date(year, month, 1)
        end = date(year + 1, 1, 1) if month == 12 else date(year, month + 1, 1)
        range_mode = False
    else:
        raise HTTPException(
            400,
            "Provide either month+year or start_date+end_date.",
        )
    days_in_window = (end - start).days
    today = date.today()

    txns = db.query(Transaction).filter(
        Transaction.date >= start,
        Transaction.date < end,
        Transaction.is_transfer.is_(False),
    ).all()

    # Refunds (negative, is_refund) are spend-side: they net against their
    # category and never count as income. See services/refund_detector.py.
    spending = [t for t in txns if t.amount > 0 or t.is_refund]
    income = [t for t in txns if t.amount < 0 and not t.is_refund]
    total_spending = sum(t.amount for t in spending)
    total_income = sum(abs(t.amount) for t in income)

    # Day-of-week (Mon=0..Sun=6 from Python's weekday())
    dow_names = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]
    dow_buckets = defaultdict(lambda: {"total": 0.0, "count": 0})
    for t in spending:
        dow = t.date.weekday()
        dow_buckets[dow]["total"] += t.amount
        dow_buckets[dow]["count"] += 1
    dow_heatmap = [
        {
            "day": dow_names[i],
            "day_index": i,
            "total": round(dow_buckets[i]["total"], 2),
            "count": dow_buckets[i]["count"],
        } for i in range(7)
    ]

    # Window-to-date forecast (only meaningful while the window is still
    # running). For a calendar month this is exactly the old month-to-date
    # arithmetic: start is the 1st, so days_elapsed == today.day.
    is_current = start <= today < end
    if is_current:
        days_elapsed = (today - start).days + 1
        mtd_spend = sum(t.amount for t in spending if t.date <= today)
        mtd_income = sum(abs(t.amount) for t in income if t.date <= today)
        daily_avg = mtd_spend / max(days_elapsed, 1)
        projected = daily_avg * days_in_window
    else:
        days_elapsed = days_in_window
        mtd_spend = total_spending
        mtd_income = total_income
        daily_avg = total_spending / max(days_in_window, 1)
        projected = total_spending

    forecast = {
        "is_current_month": is_current,
        "mtd_spend": round(mtd_spend, 2),
        "mtd_income": round(mtd_income, 2),
        "days_elapsed": days_elapsed,
        # Days in the *window*; name kept for UI compatibility.
        "days_in_month": days_in_window,
        "daily_avg": round(daily_avg, 2),
        "projected_total": round(projected, 2),
    }

    # Cash-flow waterfall: Income → Fixed → Variable → Net
    fixed_total = sum(
        t.amount for t in spending
        if (t.custom_category or t.category or "") in FIXED_CATEGORIES
    )
    variable_total = total_spending - fixed_total
    net = total_income - total_spending
    waterfall = [
        {"label": "Income", "value": round(total_income, 2), "type": "in"},
        {"label": "Fixed", "value": round(fixed_total, 2), "type": "out"},
        {"label": "Variable", "value": round(variable_total, 2), "type": "out"},
        {"label": "Net", "value": round(net, 2), "type": "net"},
    ]

    # Income sources — keyed on the normalized payer, not the raw bank
    # string. Payroll descriptors carry a per-deposit ACH trace number, so
    # keying on the raw text made every paycheck its own "source" and the
    # card never rolled up to the employer.
    sources = defaultdict(float)
    for t in income:
        key = (normalize_merchant(t.merchant_name or t.name) or "Unknown").strip()
        sources[key] += abs(t.amount)
    income_sources = sorted(
        [{"source": s, "amount": round(a, 2)} for s, a in sources.items()],
        key=lambda x: x["amount"], reverse=True,
    )[:10]

    # Savings rate
    savings_rate = round(((total_income - total_spending) / total_income) * 100, 1) if total_income > 0 else None

    payload = {
        "month": None if range_mode else month,
        "year": None if range_mode else year,
        "total_income": round(total_income, 2),
        "total_spending": round(total_spending, 2),
        "savings_rate": savings_rate,
        "dow_heatmap": dow_heatmap,
        "forecast": forecast,
        "waterfall": waterfall,
        "income_sources": income_sources,
    }
    if range_mode:
        # `end` is exclusive internally; report the inclusive bound the
        # caller asked for so the UI can echo it verbatim.
        payload["start_date"] = start.isoformat()
        payload["end_date"] = (end - timedelta(days=1)).isoformat()
    return payload


# ─── Cash Flow Forecast ─────────────────────────────────────
@router.get("/cash-flow-forecast")
def cash_flow_forecast(
    days: int = Query(default=30, ge=7, le=180),
    baseline: str = Query(
        default="median_3",
        pattern="^(median_3|median_6|last_month|rolling_90)$",
        description="Variable-spend baseline: median_3 / median_6 / last_month / rolling_90",
    ),
    db: Session = Depends(get_db),
):
    """Project the next `days` of cash flow off two signals:

      1. **Recurring charges and income** — known dates, known amounts,
         pulled from the recurring detector (paychecks, mortgage, subs).
         Seasonal merchants only emit events during their active months.

      2. **Variable spending** — a typical-day rate computed from one of
         four baselines (controlled by the `baseline` query param):
           - median_3   median monthly variable spend across the last 3
                        complete calendar months (default — outlier-robust)
           - median_6   same, last 6 months
           - last_month last complete calendar month
           - rolling_90 90-day mean (legacy; sensitive to one-off events)

    **Variable income is NOT projected forward.** Tax refunds, bonuses,
    cash gifts and similar one-off inflows happened in the past but
    shouldn't be amortized into the future — that's how the previous
    rolling-90 baseline made the forecast look unrealistically optimistic.
    Only the paychecks that the recurring detector identified as a
    cadence (and therefore expected to repeat) project forward.

    Returns a daily series + flat upcoming-events list + `baseline_meta`
    explaining what was used so the UI can show it.
    """
    today = date.today()
    horizon = today + timedelta(days=days)

    # ─── Pull recurring events out of the existing detector ──
    # We re-use `detect_recurring`'s logic by querying transactions and
    # walking forward from each merchant's `next_expected` date until we
    # exit the horizon.
    cutoff = today - timedelta(days=365)
    txns = (
        db.query(Transaction)
        .filter(
            Transaction.date >= cutoff,
            Transaction.is_transfer.is_(False),
        )
        .order_by(Transaction.date)
        .all()
    )

    # day_index → list of {kind, source, amount}
    events: dict[date, list[dict]] = defaultdict(list)

    # Recurring INCOME that we project as dated events (below). We keep the
    # whole stream so its steady-state monthly amount can be netted out of
    # the flat salary-source daily rate later — otherwise a paycheck is
    # counted twice: once as a dated inflow event, once amortized into
    # variable_income_per_day. Streams (not a name-keyed dict) because the
    # netting must re-key through _clean_source on a RAW transaction: the
    # stream's merchant label is now normalize_merchant output, which is not
    # what _clean_source(salary txn) produces.
    recurring_income_streams: list = []

    # Detection is the shared services/recurring pipeline. Grouping is by
    # NORMALIZED merchant (Pass 6, Eduardo-approved number change): raw bank
    # descriptors for one logical merchant ('WITHDRAWAL WF HOME MTG TYPE:...'
    # vs 'Wf Home Mtg Pay Id:...') used to fragment into sub-groups too small
    # to detect, so big recurring bills like the mortgage were invisible to
    # the forecast while the Recurring page (which always normalized) showed
    # them. The SAME streams list also powers the variable-spend baseline
    # netting below, so the events detector and the netting can never drift
    # apart again (the old inline copies disagreed on income tolerance, which
    # double-counted lumpy paychecks).
    def _forecast_key(t):
        raw = (t.merchant_name or t.name or "Unknown").strip()
        return normalize_merchant(raw) or raw

    forecast_streams = detect_streams(txns, merchant_key=_forecast_key)
    # Paychecks come from the household pay model (services/pay_schedule):
    # the user's schedule corrections, hidden earners, payer grouping and
    # business-day rules all apply. Detector income streams it owns are
    # skipped below so nothing is projected twice.
    from app.services.pay_schedule import income_projection
    paychecks = income_projection(db, today, horizon)
    for ev in paychecks.events:
        events[ev["date"]].append({
            "kind": "inflow",
            "source": ev["label"],
            "amount": round(ev["amount"], 2),
            "category": "Income",
            "recurring": True,
            "seasonal": False,
        })

    for stream in forecast_streams:
        if paychecks.covers(stream):
            continue
        merchant = stream.merchant
        sorted_txns = stream.txns
        median = stream.median_amount
        median_int = stream.median_interval
        is_seasonal = stream.is_seasonal
        active_months = set(stream.active_months)

        if stream.is_income:
            recurring_income_streams.append(stream)

        # Walk forward: last_date + median interval for bills; income with a
        # fitted pay calendar uses its real paydays (semi-monthly days,
        # holiday/weekend shifts, the third bi-weekly check in a month).
        latest = sorted_txns[-1]
        kind = "outflow" if latest.amount > 0 else "inflow"
        for next_date in stream.next_dates(today, horizon):
            if not is_seasonal or next_date.month in active_months:
                events[next_date].append({
                    "kind": kind,
                    "source": merchant,
                    "amount": round(abs(median), 2),
                    "category": (latest.custom_category or latest.category or None),
                    "recurring": True,
                    "seasonal": is_seasonal,
                })

    # ─── Variable-spend baseline ─────────────────────────────────
    # Build per-month variable-spend totals for the last 6 *complete*
    # calendar months (not including today's partial month). Variable =
    # total spending minus what the recurring detector already covers, so
    # we don't double-count.
    # Monthly recurring estimate (used to net out from per-month spend).
    # Derived from the SAME `forecast_streams` the events detector produced
    # above — identical window, identical semantics by construction. The two
    # inline loops that used to live here were the drift the audits kept
    # hitting (25% vs 60% income tolerance; a mixed-sign merchant slipping
    # through the inflow side as phantom recurring income).
    monthly_recurring_outflow = sum(
        s.monthly_rate for s in forecast_streams if not s.is_income
    )
    monthly_recurring_inflow = sum(
        s.monthly_rate for s in forecast_streams if s.is_income and not paychecks.covers(s)
    ) + sum(e["normalized_monthly"] for e in paychecks.earners)

    # Per-month variable spend over the last 6 complete calendar months.
    # Median of these is naturally outlier-resistant: a single bonus or
    # holiday-spending month doesn't pull the projection up; a sparse
    # incomplete month (very early in the dataset) is dropped entirely.
    monthly_variable: list[float] = []
    monthly_labels: list[str] = []
    for back in range(1, 7):  # months 1..6 ago
        y, m = shift_month(today.year, today.month, -back)
        m_start = month_start(y, m)
        m_end = month_end_exclusive(y, m)
        m_spend_txns = [t for t in txns if m_start <= t.date < m_end and t.amount > 0]
        m_income_txns = [t for t in txns if m_start <= t.date < m_end and t.amount < 0 and not t.is_refund]
        m_spend = sum(t.amount for t in m_spend_txns)
        # Skip months with very little data — likely the user hadn't
        # connected accounts yet. Threshold is intentionally low; we just
        # want to drop "0 transactions" months, not normal quiet months.
        if len(m_spend_txns) + len(m_income_txns) < 5:
            continue
        # Subtract the steady-state recurring estimate so we don't
        # double-count what the recurring detector will already project.
        monthly_variable.append(max(m_spend - monthly_recurring_outflow, 0))
        monthly_labels.append(f"{y}-{m:02d}")

    # ─── Salary-source income (separate from the variable median) ──
    # Only project income from merchants that have shown up in 3+
    # distinct calendar months over the last 6 — those are the real
    # employers / salary sources. One-off events (tax refunds, cash
    # gifts, profit-sharing, bonus deposits) appear in 1-2 months and
    # are filtered out by this threshold. For each salary source, the
    # projected monthly contribution is the median of its observed
    # monthly totals (so a single anomalous high paycheck doesn't pull
    # one source's projection up either).
    def _clean_source(merchant_name: Optional[str], name: Optional[str]) -> str:
        raw = (merchant_name or name or "").strip()
        if not raw:
            return "Unknown"
        # Strip ACH gunk
        raw = re.sub(r"\s+(TYPE:|ID:|DATA:|CO:|PPD|ACH ECC|ACH Trace).*", "", raw, flags=re.IGNORECASE)
        raw = re.sub(r"^(DEPOSIT|WITHDRAWAL|TRANSFER|PAYMENT|PURCHASE)\s+", "", raw, flags=re.IGNORECASE)
        raw = re.sub(r"\s+", " ", raw).strip()
        if raw == raw.upper() and len(raw) > 3:
            raw = raw.title()
        return raw or "Unknown"

    # Track whether each merchant's transactions land in the "Income"
    # category (a strong signal that a single appearance is salary, not
    # a one-off refund). Combined with month-presence, this makes the
    # threshold adaptive instead of demanding a flat 3-month history.
    income_by_source: dict[str, dict[tuple[int, int], float]] = defaultdict(lambda: defaultdict(float))
    income_category_hits: dict[str, int] = defaultdict(int)
    months_observed_in_data: set[tuple[int, int]] = set()
    for back in range(0, 7):  # current + last 6 months
        y, m = shift_month(today.year, today.month, -back)
        m_start = month_start(y, m)
        m_end = month_end_exclusive(y, m)
        for t in txns:
            if t.amount >= 0 or t.is_transfer:
                continue
            if not (m_start <= t.date < m_end):
                continue
            source = _clean_source(t.merchant_name, t.name)
            income_by_source[source][(y, m)] += abs(t.amount)
            cat = (t.custom_category or t.category or "").lower()
            if cat == "income":
                income_category_hits[source] += 1
            months_observed_in_data.add((y, m))

    # Adaptive presence threshold: scale with how much income history we
    # have. Brand-new users (1-2 months of data) shouldn't be told "we
    # don't see any salary yet" — give them benefit of the doubt with
    # 1-month-plus-Income-category. Established users (6+ months) get
    # the strict 3-month bar to keep one-off refunds out.
    data_depth = len(months_observed_in_data)
    if data_depth >= 6:
        presence_floor = 3
    elif data_depth >= 4:
        presence_floor = 2
    else:
        presence_floor = 1

    salary_sources: list[dict] = []
    excluded_sources: list[dict] = []
    for source, monthly_totals in income_by_source.items():
        amounts = list(monthly_totals.values())
        median_monthly = sorted(amounts)[len(amounts) // 2]
        months_observed = len(monthly_totals)
        category_hits = income_category_hits.get(source, 0)

        # Floor on the per-month median — filters out tiny cashback /
        # offer credits that hit every month (e.g. Marathon Fuel $1.58).
        AMOUNT_FLOOR = 100.0
        if median_monthly < AMOUNT_FLOOR:
            excluded_sources.append({
                "source": source,
                "reason": "below_amount_floor",
                "median_monthly": round(median_monthly, 2),
                "months_observed": months_observed,
            })
            continue

        # Inclusion: presence_floor months OR a single month *with* the
        # Income category tag (which the user/Plaid explicitly asserts is
        # salary). The Income-category fast path catches freshly-employed
        # users who haven't accumulated enough months yet.
        passes_presence = months_observed >= presence_floor
        passes_category = months_observed >= 1 and category_hits >= 2 and median_monthly >= 500

        if not (passes_presence or passes_category):
            excluded_sources.append({
                "source": source,
                "reason": "insufficient_history",
                "median_monthly": round(median_monthly, 2),
                "months_observed": months_observed,
            })
            continue

        salary_sources.append({
            "source": source,
            "median_monthly": round(median_monthly, 2),
            "months_observed": months_observed,
            "income_category_hits": category_hits,
            # Why this source qualified — useful for the UI tooltip.
            "qualification": "presence" if passes_presence else "income_category",
        })

    salary_sources.sort(key=lambda x: x["median_monthly"], reverse=True)
    excluded_sources.sort(key=lambda x: x["median_monthly"], reverse=True)
    monthly_salary_income = sum(s["median_monthly"] for s in salary_sources)

    def _median(vals: list[float]) -> Optional[float]:
        if not vals:
            return None
        s = sorted(vals)
        n = len(s)
        return s[n // 2] if n % 2 else (s[n // 2 - 1] + s[n // 2]) / 2

    if baseline == "median_3":
        spend_sample = monthly_variable[:3]
        baseline_spend = _median(spend_sample)
        baseline_label = f"Median of last {len(spend_sample)} complete month{'' if len(spend_sample) == 1 else 's'}"
    elif baseline == "median_6":
        spend_sample = monthly_variable[:6]
        baseline_spend = _median(spend_sample)
        baseline_label = f"Median of last {len(spend_sample)} complete month{'' if len(spend_sample) == 1 else 's'}"
    elif baseline == "last_month":
        spend_sample = monthly_variable[:1]
        baseline_spend = spend_sample[0] if spend_sample else None
        baseline_label = "Last complete month"
    else:  # rolling_90
        cutoff90 = today - timedelta(days=90)
        recent = [t for t in txns if t.date >= cutoff90]
        spend_90 = sum(t.amount for t in recent if t.amount > 0)
        baseline_spend = max(spend_90 - monthly_recurring_outflow * 3, 0) / 3
        spend_sample = []
        baseline_label = "Rolling 90-day mean"

    monthly_variable_spend = baseline_spend or 0.0
    variable_spend_per_day = monthly_variable_spend / 30 if monthly_variable_spend else 0.0

    # Income comes from the salary-source filter above — NOT a median of
    # all monthly inflows. This is the key fix: one-off inflows (tax
    # refunds, bonuses, mobile deposits, cashback offers) appear in 1-2
    # months over the year, so they fail the "3+ distinct months" test
    # and never enter the projection. Only merchants that pay you
    # regularly (paychecks from a primary employer, etc.) feed the
    # daily inflow rate.
    #
    # DOUBLE-COUNT FIX: recurring paychecks are now projected as dated
    # inflow events (events[] above). Any salary source whose cadence we
    # already emit as events must NOT also be amortized into the flat
    # daily rate, or income lands twice. Re-key the recurring-income
    # monthly totals via the same _clean_source used for salary_sources
    # and subtract the overlap from monthly_salary_income before deriving
    # the flat rate. Salary that has NO clean recurring cadence (irregular
    # employers) still flows through the flat rate as before.
    # Key each recurring-income stream by _clean_source of a REPRESENTATIVE
    # raw transaction (the latest one) — the same derivation salary_sources
    # uses — so the overlap subtraction below actually matches. Cleaning the
    # stream's normalized label instead would silently miss (normalized and
    # cleaned-raw spellings differ), leaving paychecks double-counted.
    recurring_income_monthly_by_source: dict[str, float] = defaultdict(float)
    for e in paychecks.earners:
        rep = e["rep"]
        recurring_income_monthly_by_source[_clean_source(rep.merchant_name, rep.name)] += e["normalized_monthly"]
    for s in recurring_income_streams:
        rep = s.txns[-1]
        recurring_income_monthly_by_source[_clean_source(rep.merchant_name, rep.name)] += s.monthly_rate
    flat_salary_income = 0.0
    for s in salary_sources:
        already_evented = recurring_income_monthly_by_source.get(s["source"], 0.0)
        flat_salary_income += max(s["median_monthly"] - already_evented, 0.0)
    variable_income_per_day = flat_salary_income / 30 if flat_salary_income else 0.0

    # Today's actual cash balance — used to translate cumulative_delta
    # into a projected balance ($X today + $Y delta = balance at day N).
    # Includes depository / checking / savings only. Used for chart
    # rendering on the Dashboard tile; the legacy cumulative_delta
    # field stays for callers that want just the change.
    starting_cash = (
        db.query(func.coalesce(func.sum(Account.current_balance), 0.0))
        .filter(Account.type.in_(("depository", "checking", "savings")), Account.status != "closed")
        .scalar()
        or 0.0
    )

    # ─── Build the daily series ──
    series = []
    cum = 0.0
    low_point = {"date": None, "delta": 0.0, "balance": starting_cash}
    for i in range(days + 1):
        d = today + timedelta(days=i)
        recurring_out = sum(ev["amount"] for ev in events[d] if ev["kind"] == "outflow")
        recurring_in = sum(ev["amount"] for ev in events[d] if ev["kind"] == "inflow")
        out = recurring_out + variable_spend_per_day
        inn = recurring_in + variable_income_per_day
        net = inn - out
        cum += net
        balance = starting_cash + cum
        if cum < low_point["delta"]:
            low_point = {
                "date": d.isoformat(),
                "delta": round(cum, 2),
                "balance": round(balance, 2),
            }
        series.append({
            "date": d.isoformat(),
            "projected_outflow": round(out, 2),
            "projected_inflow": round(inn, 2),
            "net": round(net, 2),
            "cumulative_delta": round(cum, 2),
            # Projected balance (= today's cash + cumulative delta).
            # New field. Existing callers that only read cumulative_delta
            # are unaffected.
            "balance": round(balance, 2),
            "events": events[d],
        })

    # Top-level upcoming events list, sorted chronologically
    upcoming = []
    for d, evs in sorted(events.items()):
        for ev in evs:
            upcoming.append({"date": d.isoformat(), **ev})

    return {
        "horizon_days": days,
        "today": today.isoformat(),
        "starting_cash": round(starting_cash, 2),
        "variable_spend_per_day": round(variable_spend_per_day, 2),
        "variable_income_per_day": round(variable_income_per_day, 2),
        "low_point": low_point if low_point["date"] else None,
        "series": series,
        "upcoming_events": upcoming,
        "baseline_meta": {
            "baseline": baseline,
            "label": baseline_label,
            "monthly_variable_spend": round(monthly_variable_spend, 2),
            "monthly_salary_income": round(monthly_salary_income, 2),
            # Of the detected salary, how much is already projected as
            # dated recurring events vs. amortized into the flat daily
            # rate. Sum reconciles to monthly_salary_income (modulo the
            # max(0) floor). Prevents the paycheck-double-count.
            "monthly_salary_income_evented": round(
                sum(recurring_income_monthly_by_source.values()), 2
            ),
            "monthly_salary_income_flat": round(flat_salary_income, 2),
            "salary_sources": salary_sources,
            "excluded_sources": excluded_sources,
            "presence_floor": presence_floor,
            "data_depth_months": data_depth,
            "sampled_months": monthly_labels[:len(spend_sample)] if spend_sample else [],
            "monthly_recurring_outflow": round(monthly_recurring_outflow, 2),
            "note": (
                f"Salary detection uses a {presence_floor}-month presence threshold "
                f"(adapted to your {data_depth} months of income history) plus an "
                f"Income-category fast path. Sources below ${100} median or appearing "
                f"in too few months are listed as exceptions and excluded from the "
                f"projection. Spend uses median of monthly totals to stay outlier-robust."
            ),
        },
    }


# ─── Debt payoff trajectories ────────────────────────────────
import math
import re


def _amortize(balance: float, annual_rate_pct: Optional[float], monthly_payment: Optional[float]) -> dict:
    """Standard fixed-payment amortization. Returns months remaining, total
    interest, and the principal paid down per month at the start of the
    schedule (informational — actual principal grows as the balance shrinks).

    Returns dict with whatever could be computed; missing fields are None.
    Edge cases handled:
      - Payment can't cover monthly interest → "negative amortization",
        emit a flag rather than a math error.
      - Zero or unknown rate → straight-line (balance / payment).
      - Zero or unknown payment → can't project, return Nones.
    """
    out = {"months_remaining": None, "total_interest": None, "negative_amortization": False}
    if not monthly_payment or monthly_payment <= 0 or balance <= 0:
        return out

    if annual_rate_pct and annual_rate_pct > 0:
        monthly_rate = annual_rate_pct / 100 / 12
        monthly_interest = balance * monthly_rate
        if monthly_payment <= monthly_interest:
            # Payment doesn't even cover interest — debt grows.
            out["negative_amortization"] = True
            return out
        try:
            n = -math.log(1 - (balance * monthly_rate) / monthly_payment) / math.log(1 + monthly_rate)
            n = int(math.ceil(n))
            total_interest = n * monthly_payment - balance
        except (ValueError, ZeroDivisionError):
            return out
    else:
        n = int(math.ceil(balance / monthly_payment))
        total_interest = 0.0

    out["months_remaining"] = n
    out["total_interest"] = round(total_interest, 2)
    return out


def _payment_from_notes(notes: Optional[str]) -> Optional[float]:
    """Extract '$420/mo' or '420/month' style amounts from free-text notes.
    Used for manual liabilities where the user types a hint rather than
    storing the payment in a structured field."""
    if not notes:
        return None
    m = re.search(r"\$?(\d{1,5}(?:\.\d{1,2})?)\s*/\s*(?:mo|month)", notes, re.IGNORECASE)
    return float(m.group(1)) if m else None


def _payment_from_recurring_match(db: Session, name: str, months: int = 6) -> Optional[float]:
    """Look back over `months` of transactions for ones whose merchant or
    name contains the first word of `name` (e.g. 'Hyundai'), and return the
    average monthly outflow. Useful for manual liabilities where we don't
    have structured payment info but the user is paying monthly."""
    if not name:
        return None
    head = name.lower().split()[0]
    if len(head) < 3:
        return None
    cutoff = date.today() - timedelta(days=months * 31)
    txns = (
        db.query(Transaction)
        .filter(
            Transaction.date >= cutoff,
            Transaction.amount > 0,  # outflow
        )
        .all()
    )
    matching = [
        t for t in txns
        if head in (t.name or "").lower() or head in (t.merchant_name or "").lower()
    ]
    if not matching:
        return None
    total = sum(t.amount for t in matching)
    # Approximate by spreading across the lookback window — undercounts if
    # the user's only had this loan for part of that window, but close enough.
    return total / months


@router.get("/safe-to-spend")
def safe_to_spend(db: Session = Depends(get_db)):
    """How much can I spend before my next paycheck without touching bills
    or my usual budget? See app/services/safe_to_spend.py for the math —
    this handler just supplies "today" so the service stays pure/testable.
    """
    return compute_safe_to_spend(db, today=date.today())


@router.get("/weekly-digest")
def weekly_digest(
    week_ending: Optional[date] = Query(
        default=None,
        description="ISO date (YYYY-MM-DD) the digest's 7-day window ends on. Defaults to today.",
    ),
    db: Session = Depends(get_db),
):
    """One-page "what happened / what's coming / what changed this week"
    summary. See app/services/weekly_digest.py — this handler only parses
    the query param and supplies "today" as the default week_ending.
    """
    week_end = week_ending or date.today()
    return compute_weekly_digest(db, week_ending=week_end)


@router.get("/debt-payoff")
def debt_payoff(db: Session = Depends(get_db)):
    """Compute amortization for every active liability — Plaid mortgage and
    credit-card accounts plus manual liabilities (auto loan, student loan, etc.)
    For each, return balance, rate (when known), monthly payment, months
    remaining, projected payoff date, and total remaining interest."""
    today = date.today()
    debts = []

    # ─── Plaid liability accounts ────────────────────────
    accounts = (
        db.query(Account)
        .filter(Account.type.in_(["loan", "credit"]))
        .filter(Account.current_balance > 0)
        .all()
    )
    for a in accounts:
        balance = float(a.current_balance or 0)
        if balance < 1:
            continue

        rate = None
        payment = None
        kind = a.type
        if a.type == "loan":
            mtg = db.query(MortgageDetail).filter_by(account_id=a.id).first()
            if mtg:
                rate = mtg.interest_rate_percentage
                payment = mtg.next_monthly_payment
                kind = "mortgage"
        elif a.type == "credit":
            cc = db.query(CreditCardDetail).filter_by(account_id=a.id).first()
            if cc:
                if cc.aprs:
                    purchase_apr = next(
                        (apr for apr in cc.aprs if "purchase" in (apr.get("apr_type") or "").lower()),
                        None,
                    )
                    if purchase_apr:
                        rate = purchase_apr.get("apr_percentage")
                # Use the minimum payment when nothing else is known. The user
                # should ideally pay more than minimum, but the projection is
                # still useful as a "worst case at minimum" reference.
                payment = cc.minimum_payment_amount
                kind = "credit_card"

        amort = _amortize(balance, rate, payment)
        payoff_date = (
            (today + timedelta(days=int(amort["months_remaining"] * 30)))
            if amort["months_remaining"]
            else None
        )

        debts.append({
            "id": a.id,
            "source": "plaid",
            "kind": kind,
            "name": a.custom_name or a.name,
            "institution": a.institution_name,
            "mask": a.mask,
            "balance": round(balance, 2),
            "annual_rate_pct": rate,
            "monthly_payment": round(payment, 2) if payment else None,
            "months_remaining": amort["months_remaining"],
            "payoff_date": payoff_date.isoformat() if payoff_date else None,
            "total_interest_remaining": amort["total_interest"],
            "negative_amortization": amort["negative_amortization"],
        })

    # ─── Manual liabilities ──────────────────────────────
    manual = db.query(ManualAsset).filter_by(side="liability").all()
    for m in manual:
        balance = float(m.current_value or 0)
        if balance < 1:
            continue

        # Manual liabilities don't have structured rate/payment fields, so we
        # try a couple of heuristics in order: (1) parse the notes for a
        # '$X/mo' hint, (2) detect a recurring outflow whose merchant matches
        # the liability name. Either way, no rate — the projection without
        # interest is a "worst case" upper bound on time to payoff.
        payment = _payment_from_notes(m.notes) or _payment_from_recurring_match(db, m.name)
        amort = _amortize(balance, None, payment)
        payoff_date = (
            (today + timedelta(days=int(amort["months_remaining"] * 30)))
            if amort["months_remaining"]
            else None
        )

        debts.append({
            "id": m.id,
            "source": "manual",
            "kind": m.type or "liability",
            "name": m.name,
            "institution": None,
            "mask": None,
            "balance": round(balance, 2),
            "annual_rate_pct": None,
            "monthly_payment": round(payment, 2) if payment else None,
            "months_remaining": amort["months_remaining"],
            "payoff_date": payoff_date.isoformat() if payoff_date else None,
            "total_interest_remaining": amort["total_interest"],
            "negative_amortization": amort["negative_amortization"],
            "notes": m.notes,
        })

    household = _apply_loans_page_terms(db, debts)

    # Sort: longest-remaining first (mortgage at the top usually). Items
    # that couldn't be projected go to the bottom so the math-known ones
    # are visible without scrolling.
    debts.sort(key=lambda d: (d["months_remaining"] is None, -(d["months_remaining"] or 0)))

    total_balance = sum(d["balance"] for d in debts)
    total_interest = sum((d["total_interest_remaining"] or 0) for d in debts)
    # What leaves the bank each month: escrow rides along with a mortgage payment.
    total_monthly = sum((d["monthly_payment"] or 0) + (d.get("escrow_monthly") or 0) for d in debts)
    return {
        "today": today.isoformat(),
        "debts": debts,
        "total_balance": round(total_balance, 2),
        "total_interest_remaining": round(total_interest, 2),
        "total_monthly_payments": round(total_monthly, 2),
        "count": len(debts),
        # When every loan is gone, as the Loans page works it out. None when
        # no loan has terms on file.
        "debt_free_date": household.get("debt_free_date"),
        "months_to_debt_free": household.get("months_to_debt_free"),
        "loans_without_terms": household.get("loans_without_terms", []),
    }


def _apply_loans_page_terms(db: Session, debts: list) -> dict:
    """Make each loan here agree with the Loans page, and return the
    household's debt-free date.

    This endpoint used to amortize a mortgage with the servicer's whole
    monthly payment, escrow included, which paid it off years early, and to
    give a manual loan no interest rate at all. The Loans page already has
    the right terms (principal and interest split from escrow, stored rates,
    per-tranche schedules, the owner's saved overrides), so its answer wins
    wherever it has one. Credit cards and loans it has no terms for keep the
    estimate made above.
    """
    try:
        from app.routers.loans import collect_debts, list_loans
        from app.services import plan_inputs
        from app.services.debt_plan import summarize

        saved = plan_inputs.load(db, "loans")[0] or {}
        loans = list_loans(db)["loans"]
        overrides = plan_inputs.summary_overrides(saved.get("overrides") or {}, loans)
        planned, excluded = collect_debts(db, overrides)
        summary = summarize(planned) if planned else None
    except Exception:  # noqa: BLE001 - the page still works on its own estimate
        return {}
    if not summary:
        return {"loans_without_terms": [e["name"] for e in excluded]}
    by_id = {loan["id"]: loan for loan in summary["loans"]}
    for d in debts:
        loan = by_id.get(("acct-" if d["source"] == "plaid" else "liab-") + str(d["id"]))
        if not loan or not loan.get("months"):
            continue
        escrow = loan.get("escrow") or 0.0
        d.update({
            "annual_rate_pct": round(loan["rate"] * 100, 3) if loan.get("rate") else d["annual_rate_pct"],
            # Principal and interest only; escrow is beside it.
            "monthly_payment": round(loan["monthly_payment"] - escrow, 2),
            "escrow_monthly": round(escrow, 2) or None,
            "months_remaining": loan["months"],
            "payoff_date": loan["payoff_date"],
            "total_interest_remaining": loan["interest_remaining"],
            "negative_amortization": False,
            "on_loans_page": True,
        })
    return {
        "debt_free_date": summary["totals"]["debt_free_date"],
        "months_to_debt_free": summary["totals"]["months_to_debt_free"],
        "loans_without_terms": [e["name"] for e in excluded],
    }


# ─── First-time merchants ────────────────────────────────────
@router.get("/first-time-merchants")
def first_time_merchants(
    month: int = Query(...),
    year: int = Query(...),
    db: Session = Depends(get_db),
):
    """Return merchants whose first-ever transaction (in the local DB)
    falls inside the given month. Useful for catching new subscriptions
    or one-off splurges that are easy to miss in a busy month."""
    start = date(year, month, 1)
    end = date(year + 1, 1, 1) if month == 12 else date(year, month + 1, 1)

    # Build the set of merchants seen *before* the start of this month.
    prior = (
        db.query(Transaction)
        .filter(
            Transaction.date < start,
            Transaction.is_transfer.is_(False),
        )
        .all()
    )
    seen_keys = set()
    for t in prior:
        key = ((t.merchant_name or t.name or "").strip().lower())
        if key:
            seen_keys.add(key)

    cur = (
        db.query(Transaction)
        .filter(
            Transaction.date >= start,
            Transaction.date < end,
            Transaction.is_transfer.is_(False),
            Transaction.amount > 0,  # spending only — incoming wires aren't usually surprises
        )
        .all()
    )
    new_by_key: dict = defaultdict(list)
    for t in cur:
        key = ((t.merchant_name or t.name or "").strip().lower())
        if key and key not in seen_keys:
            new_by_key[key].append(t)

    out = []
    for key, lst in new_by_key.items():
        first = min(lst, key=lambda t: t.date)
        category = first.custom_category or first.category or "Uncategorized"
        out.append({
            "merchant": first.merchant_name or first.name or "Unknown",
            "category": category,
            "icon": CATEGORY_ICONS.get(category, "📦"),
            "first_date": first.date.isoformat(),
            "first_amount": round(first.amount, 2),
            "transaction_count": len(lst),
            "total_amount": round(sum(t.amount for t in lst), 2),
        })

    out.sort(key=lambda r: r["total_amount"], reverse=True)
    return {
        "month": month,
        "year": year,
        "new_merchants": out,
        "count": len(out),
    }


# ─── Cash flow health (emergency runway + bill stress) ───────
@router.get("/cash-flow-health")
def cash_flow_health(db: Session = Depends(get_db)):
    """Two-number cash-flow health check:

      - Emergency runway: liquid balances ÷ avg monthly spend (months).
      - Bill stress:     recurring outflows ÷ avg monthly income (% of paycheck).

    Liquid = checking + savings (instant access) + taxable brokerage
    (2-day liquid via sell + ACH; penalty-free; ofteñ 0% LTCG in low-
    income years). Mirrors the Financial Pulse runway logic so the two
    tiles agree on what counts as deployable in an emergency. Tagged
    via Account.type for depository and tax_bucket='taxable' for
    brokerage. tax_deferred (401k/IRA), roth, hsa, and excluded
    accounts are intentionally NOT counted.
    """
    today = date.today()
    cutoff90 = today - timedelta(days=90)

    # Liquid reserves: depository (instant) + taxable brokerage (2-day liquid)
    pure_cash_total = sum(
        float(a.current_balance or 0)
        for a in db.query(Account).filter(Account.type == "depository").all()
    )
    taxable_brokerage_total = sum(
        float(a.current_balance or 0)
        for a in db.query(Account).filter(Account.tax_bucket == "taxable").all()
    )
    liquid_total = pure_cash_total + taxable_brokerage_total

    # Spend / income over the last 90 days, excluding transfers.
    txns = (
        db.query(Transaction)
        .filter(
            Transaction.date >= cutoff90,
            Transaction.is_transfer.is_(False),
        )
        .all()
    )
    spend_90 = sum(t.amount for t in txns if t.amount > 0)
    income_90 = sum(abs(t.amount) for t in txns if t.amount < 0 and not t.is_refund)
    avg_monthly_spend = round(spend_90 / 3, 2) if spend_90 else 0.0
    avg_monthly_income = round(income_90 / 3, 2) if income_90 else 0.0

    runway_months = round(liquid_total / avg_monthly_spend, 2) if avg_monthly_spend > 0 else None

    # Recurring outflows — the shared services/recurring detector over the
    # last year of spend (outflow-only query). Normalized-merchant grouping
    # (Pass 6): fragmented raw descriptors for one biller no longer hide
    # from the bill-stress number, matching the Recurring page.
    cutoff365 = today - timedelta(days=365)
    rt = db.query(Transaction).filter(
        Transaction.date >= cutoff365,
        Transaction.is_transfer.is_(False),
        Transaction.amount > 0,
    ).all()

    def _pulse_key(t):
        raw = (t.merchant_name or t.name or "Unknown").strip()
        return normalize_merchant(raw) or raw

    monthly_recurring_outflow = sum(
        s.monthly_rate
        for s in detect_streams(rt, merchant_key=_pulse_key)
        if not s.is_income
    )

    bill_stress_pct = round((monthly_recurring_outflow / avg_monthly_income) * 100, 1) if avg_monthly_income > 0 else None

    # Status banding for the UI
    if runway_months is None:
        runway_status = "unknown"
    elif runway_months >= 6:
        runway_status = "healthy"
    elif runway_months >= 3:
        runway_status = "moderate"
    else:
        runway_status = "thin"

    if bill_stress_pct is None:
        bill_status = "unknown"
    elif bill_stress_pct < 50:
        bill_status = "healthy"
    elif bill_stress_pct < 70:
        bill_status = "moderate"
    else:
        bill_status = "high"

    return {
        "liquid_balance": round(liquid_total, 2),
        "liquid_breakdown": {
            "cash": round(pure_cash_total, 2),
            "taxable_brokerage": round(taxable_brokerage_total, 2),
        },
        "avg_monthly_spend": avg_monthly_spend,
        "avg_monthly_income": avg_monthly_income,
        "monthly_recurring_outflow": round(monthly_recurring_outflow, 2),
        "runway_months": runway_months,
        "runway_status": runway_status,
        "bill_stress_pct": bill_stress_pct,
        "bill_status": bill_status,
    }


# ─── Anomaly Insight Cards ─────────────────────────────────
@router.get("/top-merchants")
def top_merchants(
    months: int = Query(6, ge=1, le=24, description="Lookback window in months. Ignored if start_date/end_date provided."),
    limit: int = Query(20, ge=1, le=100),
    business_id: Optional[int] = Query(None, description="Filter to one business"),
    start_date: Optional[date] = Query(
        None,
        description=(
            "ISO date YYYY-MM-DD. Lower bound (inclusive). When paired "
            "with end_date, the explicit range overrides the months "
            "lookback. Used by the MCP server for arbitrary windows."
        ),
    ),
    end_date: Optional[date] = Query(
        None,
        description="ISO date YYYY-MM-DD. Upper bound (EXCLUSIVE). Pair with start_date.",
    ),
    db: Session = Depends(get_db),
):
    """Top merchants by total $ spent in the lookback window, with a
    sparkline showing month-over-month spend at each merchant. Used by
    the Spending & Income page's "Top merchants" table.

    Two ways to bound the range, in priority order:
      1. start_date + end_date (arbitrary half-open range)
      2. months (rolling lookback ending today; the existing UI shape)

    Half-supplied ranges are rejected with 400 — silently falling back
    to the months default would mislead callers who got the args wrong.

    Optional business_id filter constrains to transactions tagged to
    that business — useful for the per-business dashboard view.
    """
    if (start_date is None) != (end_date is None):
        raise HTTPException(
            status_code=400,
            detail="start_date and end_date must be provided together.",
        )

    today = date.today()
    if start_date is not None and end_date is not None:
        if end_date <= start_date:
            raise HTTPException(
                status_code=400,
                detail="end_date must be strictly after start_date (range is half-open).",
            )
        range_start = start_date
        range_end = end_date
        # Effective months for sparkline scaling: round up so the chart
        # has at least one bucket. The sparkline is informational; users
        # passing an arbitrary range care about the totals + counts.
        days = (range_end - range_start).days
        effective_months = max(1, (days + 30) // 31)
    else:
        range_start = today - timedelta(days=months * 31)
        range_end = today + timedelta(days=1)  # include today (half-open)
        effective_months = months

    q = db.query(Transaction).filter(
        Transaction.date >= range_start,
        Transaction.date < range_end,
        Transaction.amount > 0,  # outflows only
        Transaction.is_transfer == False,  # noqa: E712
    )
    if business_id is not None:
        q = q.filter(Transaction.business_id == business_id)
    txns = q.all()

    # Group by normalized merchant
    by_merchant = defaultdict(list)
    for t in txns:
        raw = t.merchant_name or t.name or "Unknown"
        norm = normalize_merchant(raw) or raw
        by_merchant[norm].append(t)

    # Build entries with monthly sparkline.
    # Sparkline anchor: end of range when an explicit window is given,
    # else "today" for the months-lookback shape (back-compat).
    sparkline_anchor = (range_end - timedelta(days=1)) if start_date is not None else today
    out = []
    for merchant, ts in by_merchant.items():
        total = sum(x.amount for x in ts)
        # Per-month buckets
        monthly = defaultdict(float)
        for t in ts:
            key = (t.date.year, t.date.month)
            monthly[key] += t.amount
        # Sparkline: last `effective_months` months, oldest → newest, ending at anchor
        sparkline = []
        for back in range(effective_months - 1, -1, -1):
            y = sparkline_anchor.year + (sparkline_anchor.month - back - 1) // 12
            m = ((sparkline_anchor.month - back - 1) % 12) + 1
            sparkline.append(round(monthly.get((y, m), 0.0), 2))
        out.append({
            "merchant": merchant,
            "total": round(total, 2),
            "txn_count": len(ts),
            "avg_per_txn": round(total / len(ts), 2),
            "sparkline": sparkline,
        })
    out.sort(key=lambda x: x["total"], reverse=True)
    return {"merchants": out[:limit], "months": effective_months}


@router.get("/spending-heatmap")
def spending_heatmap(
    days: int = Query(365, ge=30, le=730),
    db: Session = Depends(get_db),
):
    """365-day calendar heatmap of daily spending. Returns one entry per
    day with date + total outflow + transaction count. Frontend renders
    as a GitHub-contribution-graph style grid colored by intensity."""
    today = date.today()
    cutoff = today - timedelta(days=days)
    txns = (
        db.query(Transaction)
        .filter(
            Transaction.date >= cutoff,
            Transaction.amount > 0,
            Transaction.is_transfer == False,  # noqa: E712
        )
        .all()
    )
    by_day = defaultdict(lambda: {"total": 0.0, "count": 0})
    for t in txns:
        by_day[t.date]["total"] += t.amount
        by_day[t.date]["count"] += 1

    days_out = []
    for i in range(days + 1):
        d = cutoff + timedelta(days=i)
        days_out.append({
            "date": d.isoformat(),
            "total": round(by_day[d]["total"], 2),
            "count": by_day[d]["count"],
        })
    # Distribution stats so frontend can pick color thresholds
    daily_totals = sorted([d["total"] for d in days_out if d["total"] > 0])
    if daily_totals:
        p25 = daily_totals[len(daily_totals) // 4]
        p50 = daily_totals[len(daily_totals) // 2]
        p75 = daily_totals[3 * len(daily_totals) // 4]
        p90 = daily_totals[9 * len(daily_totals) // 10]
    else:
        p25 = p50 = p75 = p90 = 0.0
    return {
        "days": days_out,
        "thresholds": {
            "p25": round(p25, 2),
            "p50": round(p50, 2),
            "p75": round(p75, 2),
            "p90": round(p90, 2),
        },
    }


# Generic tokens found in bank deposit memos that don't identify the payer.
# Used to collapse a description into a coarse payer "signature" at runtime, so
# the income trend can be filtered by recurrence rather than a hardcoded keyword
# list. These are bank/transaction-format words, NOT anything household-specific.
_DEPOSIT_NOISE_TOKENS = frozenset({
    "DEPOSIT", "ACH", "TYPE", "PAYROLL", "ID", "DIRECT", "PAY", "MOBILE",
    "CHK", "DEP", "CHECK", "INTERNET", "TRANSFER", "FROM", "ACCOUNT", "ENDING",
    "REF", "RATE", "APY", "EARNED", "SPLIT", "THE", "AND", "INC", "LLC",
})
# Recurring-income detection knobs.
_RECURRING_INCOME_MIN_MONTHS = 2      # a payer must deposit in >= this many months
_INCOME_MICRODEPOSIT_FLOOR = 50.0     # ignore sub-$50 credits (interest / cashback)


def _payer_key(name) -> str:
    """Collapse a deposit description to a coarse payer signature — the first two
    meaningful tokens, uppercased, with digits/IDs and format-noise stripped.
    Lets us group deposits by source from the data itself, with no hardcoded
    employer or memo strings."""
    tokens = [
        t for t in re.sub(r"[^A-Za-z]+", " ", (name or "").upper()).split()
        if t not in _DEPOSIT_NOISE_TOKENS and len(t) > 2
    ]
    return " ".join(tokens[:2])


@router.get("/spending-trend")
def spending_trend(
    months: int = Query(
        4, ge=1, le=12,
        description="Number of prior calendar months to average for the baseline "
                    "line (a trailing moving average).",
    ),
    db: Session = Depends(get_db),
):
    """Month-to-date spending pace vs a trailing moving-average baseline.

    Powers the "Spending pace" dashboard tile. Returns this month's
    cumulative spend by day-of-month alongside a baseline curve that is the
    average of the prior `months` calendar months' cumulative-by-day curves
    (i.e. a `months`-month moving average). The two share a day-of-month X
    axis, so the chart answers "is my spending this month ahead of or behind
    my usual pace?" at a glance.

    Spending definition matches the rest of the app (spending-heatmap,
    spending-summary): positive amounts, excluding transfers — CC autopay,
    internal account moves and loan principal aren't real outflow.
    """
    today = date.today()
    cy, cm, cd = today.year, today.month, today.day
    days_in_month = calendar.monthrange(cy, cm)[1]

    # The prior `months` calendar months, excluding the current partial one.
    baseline_months: list[tuple[int, int]] = []
    y, m = cy, cm
    for _ in range(months):
        m -= 1
        if m == 0:
            m, y = 12, y - 1
        baseline_months.append((y, m))
    baseline_months.reverse()  # oldest → newest (cosmetic, for the label list)

    # One query covers the whole window: earliest baseline month → today.
    earliest = date(baseline_months[0][0], baseline_months[0][1], 1)
    rows = (
        db.query(Transaction.date, Transaction.amount)
        .filter(
            Transaction.date >= earliest,
            Transaction.date <= today,
            Transaction.amount > 0,
            Transaction.is_transfer == False,  # noqa: E712
        )
        .all()
    )
    by_day: dict[date, float] = defaultdict(float)
    for d, amt in rows:
        by_day[d] += amt

    # Income trend = recurring paychecks only. Credits (amount < 0), excluding
    # transfers, restricted to depository accounts (a credit-card refund isn't
    # income). Stored as a positive magnitude to share the spend axis.
    dep_account_ids = [
        a_id for (a_id,) in db.query(Account.id)
        .filter(Account.type == "depository").all()
    ]
    income_rows = (
        db.query(Transaction.date, Transaction.amount, Transaction.name)
        .filter(
            Transaction.date >= earliest,
            Transaction.date <= today,
            Transaction.amount < 0,
            Transaction.is_transfer == False,  # noqa: E712
            Transaction.account_id.in_(dep_account_ids),
        )
        .all()
    )
    # Constancy filter: keep only recurring income streams. Derive a payer
    # signature from each deposit memo and treat a payer that lands in >= N
    # distinct months as a paycheck-like source. One-offs (a semiannual bonus, a
    # tax refund) appear in a single month and drop out; sub-floor micro-deposits
    # (interest) are ignored. This replaces the old keyword list — fully
    # data-driven, with nothing household-specific hardcoded.
    payer_months: dict[str, set] = defaultdict(set)
    for d, amt, name in income_rows:
        if -amt >= _INCOME_MICRODEPOSIT_FLOOR:
            key = _payer_key(name)
            if key:
                payer_months[key].add((d.year, d.month))
    recurring_payers = {
        k for k, seen in payer_months.items()
        if len(seen) >= _RECURRING_INCOME_MIN_MONTHS
    }
    # If the window is too short to judge recurrence, don't filter — showing
    # everything beats blanking the line.
    window_months = {(d.year, d.month) for d, _, _ in income_rows}
    can_judge_recurrence = len(window_months) >= _RECURRING_INCOME_MIN_MONTHS

    income_by_day: dict[date, float] = defaultdict(float)
    for d, amt, name in income_rows:
        val = -amt  # flip sign → positive inflow
        if val < _INCOME_MICRODEPOSIT_FLOOR:
            continue
        if can_judge_recurrence and _payer_key(name) not in recurring_payers:
            continue
        income_by_day[d] += val

    def _cum(src: dict[date, float], yy: int, mm: int, upto_day: int) -> float:
        """Cumulative value from `src` in (yy, mm) through `upto_day` (inclusive)."""
        last = calendar.monthrange(yy, mm)[1]
        return round(sum(
            src.get(date(yy, mm, day), 0.0)
            for day in range(1, min(upto_day, last) + 1)
        ), 2)

    def month_cum(yy: int, mm: int, upto_day: int) -> float:
        """Cumulative spend in (yy, mm) through day `upto_day` (inclusive)."""
        return _cum(by_day, yy, mm, upto_day)

    # Only average over baseline months that actually have transactions — a
    # missing month would otherwise contribute 0 and drag the baseline down.
    # Spend and income are filtered independently (a month could plausibly have
    # one but not the other).
    present = {(d.year, d.month) for d in by_day}
    avg_months = [mk for mk in baseline_months if mk in present] or baseline_months
    income_present = {(d.year, d.month) for d in income_by_day}
    income_avg_months = [mk for mk in baseline_months if mk in income_present] or baseline_months

    points = []
    for day in range(1, days_in_month + 1):
        base_vals = [month_cum(yy, mm, day) for (yy, mm) in avg_months]
        inc_vals = [_cum(income_by_day, yy, mm, day) for (yy, mm) in income_avg_months]
        row = {
            "day": day,
            "baseline": round(sum(base_vals) / len(base_vals), 2),
            "income_baseline": round(sum(inc_vals) / len(inc_vals), 2),
        }
        if day <= cd:
            row["mtd"] = month_cum(cy, cm, day)
        points.append(row)

    mtd_total = month_cum(cy, cm, cd)
    baseline_to_date = points[cd - 1]["baseline"] if 0 < cd <= len(points) else 0.0
    baseline_full = points[-1]["baseline"] if points else 0.0
    income_baseline_to_date = points[cd - 1]["income_baseline"] if 0 < cd <= len(points) else 0.0
    income_baseline_full = points[-1]["income_baseline"] if points else 0.0
    delta = round(mtd_total - baseline_to_date, 2)
    pct = round(delta / baseline_to_date * 100, 1) if baseline_to_date else None
    # Pace-adjusted projection: extend the current pace along the baseline's
    # typical shape rather than assuming a flat daily rate.
    projected = round(mtd_total / baseline_to_date * baseline_full, 2) if baseline_to_date else None

    return {
        "month": cm,
        "year": cy,
        "today": cd,
        "days_in_month": days_in_month,
        "baseline_window": len(avg_months),
        "baseline_months": [f"{yy}-{mm:02d}" for (yy, mm) in avg_months],
        "income_baseline_window": len(income_avg_months),
        "points": points,
        "mtd_total": mtd_total,
        "baseline_to_date": baseline_to_date,
        "baseline_full": baseline_full,
        "income_baseline_to_date": income_baseline_to_date,
        "income_baseline_full": income_baseline_full,
        "projected_month_end": projected,
        "delta": delta,
        "pct": pct,
        "ahead": delta > 0,  # True = spending MORE than usual by now
    }


@router.get("/networth-yoy")
def networth_yoy(db: Session = Depends(get_db)):
    """Year-over-year net worth comparison. Returns paired (current_date,
    prior_year_value) so the chart can overlay last year's trajectory."""
    today = date.today()
    one_year_ago = today - timedelta(days=365)
    snapshots = (
        db.query(NetWorthSnapshot)
        .order_by(NetWorthSnapshot.date)
        .all()
    )
    if not snapshots:
        return {"current": [], "prior_year": []}

    # Build a date → net_worth lookup
    by_date = {s.date: s.net_worth for s in snapshots}

    # Walk the last 365 days and try to find a matching snapshot from
    # exactly 365 days earlier. Falls back to closest-prior snapshot.
    out_current = []
    out_prior = []
    sorted_dates = sorted(by_date.keys())
    for s in snapshots:
        if s.date < one_year_ago:
            continue
        out_current.append({"date": s.date.isoformat(), "value": s.net_worth})
        # Look for snapshot ~365 days earlier
        target = s.date - timedelta(days=365)
        # Find the closest snapshot at or before `target`
        closest = None
        for d in sorted_dates:
            if d <= target:
                closest = d
            else:
                break
        if closest:
            out_prior.append({"date": s.date.isoformat(), "value": by_date[closest]})
    return {"current": out_current, "prior_year": out_prior}


@router.get("/financial-pulse")
def financial_pulse(
    monthly_payroll_deferral: float = Query(
        0.0, ge=0, le=100000,
        description="Monthly 401k / Roth 401k / 403(b) / 457 payroll deferral that "
                    "doesn't show up in bank transactions (it's deducted before the "
                    "paycheck hits the bank). Added to income for the 'true' savings "
                    "rate, which corrects the systematic understatement from Plaid-"
                    "only data. 0 = use visible bank-only rate.",
    ),
    db: Session = Depends(get_db),
):
    """Single-number "how's it going?" health score (0-100) plus
    component breakdown. Aggregates four signals:

      - Liquidity: cash ÷ monthly outflow (months of runway)
      - Savings rate: (income - expenses) ÷ income
      - Budget adherence: % of budget categories under budget this month
      - Debt service: liabilities ÷ assets

    Each component scored 0-100 and weighted equally. Lets a non-
    finance-savvy user open the app and see one number that means
    "you're fine" or "needs attention."
    """
    today = date.today()
    month_start = today.replace(day=1)
    # 90-day rolling window for inflow/outflow averaging — stable
    # against month-end timing variance and lumpy single-month
    # expenses. Normalized to monthly equivalents below.
    last_90 = today - timedelta(days=90)

    # ── Liquidity: months of runway ──
    # Two layers, both count as runway:
    #   1. Depository / checking / savings — instant access
    #   2. Taxable brokerage (tax_bucket='taxable') — 2-day liquid via
    #      sell + ACH; penalty-free; often 0% LTCG in low-income years.
    #      Tagged via the existing per-account tax_bucket field.
    # tax_deferred (401k/IRA), roth (earmarked), and excluded (HELOC-
    # borrowed brokerage etc.) are intentionally NOT counted.
    liquid_types = ("depository", "checking", "savings")
    pure_cash = (
        db.query(func.coalesce(func.sum(Account.current_balance), 0.0))
        .filter(Account.type.in_(liquid_types))
        .scalar()
        or 0.0
    )
    taxable_brokerage = (
        db.query(func.coalesce(func.sum(Account.current_balance), 0.0))
        .filter(Account.tax_bucket == "taxable")
        .scalar()
        or 0.0
    )
    available_runway = pure_cash + taxable_brokerage

    # 90-day total outflow → divide by 3 for monthly equivalent.
    # More stable than a 30-day snapshot which gets twitchy from
    # month-end timing of bills.
    raw_outflow_90d = (
        db.query(func.coalesce(func.sum(Transaction.amount), 0.0))
        .filter(
            Transaction.date >= last_90,
            Transaction.amount > 0,
            Transaction.is_transfer == False,  # noqa: E712
        )
        .scalar()
        or 0.0
    )
    monthly_outflow = raw_outflow_90d / 3.0
    runway_months = (available_runway / monthly_outflow) if monthly_outflow > 0 else 999
    # Score: 0 months = 0, 6+ months = 100. Most personal-finance
    # guidance pegs "healthy" at 3-6 months emergency fund equivalent;
    # we anchor 100 at 6 months, but with taxable brokerage included,
    # most invested users will score very high — which is honest:
    # they really do have plenty of runway accessible if needed.
    liquidity_score = max(0, min(100, (runway_months / 6.0) * 100))

    # ── Savings rate (90-day average, monthly equivalents) ──
    # Two flavors:
    #   visible_savings_rate = (bank_inflow − bank_outflow) / bank_inflow
    #     What's actually flowing through bank accounts. Systematically
    #     understates true savings because 401k payroll deferrals never
    #     touch the bank — they're deducted before the paycheck arrives.
    #   true_savings_rate = (visible_savings + payroll_deferral) / true_gross
    #     Adds the user-provided monthly_payroll_deferral to both income
    #     and savings. This is the number that reflects actual savings
    #     behavior including pre-tax payroll contributions.
    raw_inflow_90d = (
        db.query(func.coalesce(func.sum(-Transaction.amount), 0.0))
        .filter(
            Transaction.date >= last_90,
            Transaction.amount < 0,
            Transaction.is_transfer == False,  # noqa: E712
            Transaction.is_refund == False,    # noqa: E712 — refunds are not income
        )
        .scalar()
        or 0.0
    )
    monthly_inflow = raw_inflow_90d / 3.0
    if monthly_inflow > 0:
        visible_savings_rate = (monthly_inflow - monthly_outflow) / monthly_inflow
    else:
        visible_savings_rate = 0
    # True rate adds payroll deferral to both numerator and denominator.
    # Net effect: true rate is always >= visible rate (assuming deferral > 0).
    true_gross = monthly_inflow + monthly_payroll_deferral
    if true_gross > 0:
        true_savings = (monthly_inflow - monthly_outflow) + monthly_payroll_deferral
        true_savings_rate = true_savings / true_gross
    else:
        true_savings_rate = 0
    # Score uses the TRUE rate when payroll deferral is set; otherwise
    # falls back to visible. 0% → 0, 30%+ → 100 (FIRE-grade).
    rate_for_score = true_savings_rate if monthly_payroll_deferral > 0 else visible_savings_rate
    savings_score = max(0, min(100, (rate_for_score / 0.30) * 100))

    # ── Debt service: liabilities ÷ total assets ──
    assets = (
        db.query(func.coalesce(func.sum(Account.current_balance), 0.0))
        .filter(Account.type.in_(("depository", "checking", "savings", "investment", "brokerage")))
        .scalar()
        or 0.0
    )
    liabilities = (
        db.query(func.coalesce(func.sum(Account.current_balance), 0.0))
        .filter(Account.type.in_(("credit", "loan", "mortgage")))
        .scalar()
        or 0.0
    )
    if assets > 0:
        debt_ratio = liabilities / assets
    else:
        debt_ratio = 1.0
    # Score: 0% debt = 100, 100%+ debt = 0
    debt_score = max(0, min(100, (1 - debt_ratio) * 100))

    # ── Budget adherence — pace-aware, from this month's real budget.
    # Was a hardcoded 75 at 15% weight for a long time; a constant inside
    # the one number the Dashboard asks the user to trust. See
    # services/budget_health.py for the definition.
    adherence = budget_adherence(db, today)

    # Composite score (weighted average). When there's no budget at all
    # the component is dropped and the other three are re-normalized —
    # better to score what we know than to invent a filler value.
    weights = {"liquidity": 0.30, "savings": 0.30, "debt": 0.25, "budget": 0.15}
    if adherence is None:
        remaining = weights["liquidity"] + weights["savings"] + weights["debt"]
        weights = {
            "liquidity": weights["liquidity"] / remaining,
            "savings": weights["savings"] / remaining,
            "debt": weights["debt"] / remaining,
            "budget": 0.0,
        }
        budget_score = None
    else:
        budget_score = adherence["score"]
    overall = (
        liquidity_score * weights["liquidity"]
        + savings_score * weights["savings"]
        + debt_score * weights["debt"]
        + (budget_score or 0.0) * weights["budget"]
    )

    return {
        "score": round(overall, 1),
        "components": {
            "liquidity": {
                "score": round(liquidity_score, 1),
                "value": round(runway_months, 1),
                "label": "months of runway",
                "weight": weights["liquidity"],
                # Breakdown so the UI can show "Cash $X + Brokerage $Y"
                "pure_cash": round(pure_cash, 2),
                "taxable_brokerage": round(taxable_brokerage, 2),
                "available_runway": round(available_runway, 2),
            },
            "savings": {
                "score": round(savings_score, 1),
                "value": round(rate_for_score * 100, 1),
                "label": "savings rate %",
                "weight": weights["savings"],
                # Both flavors so the UI can show "20% visible / 33% true"
                # when payroll_deferral is set, or just one number otherwise.
                "visible_rate_pct": round(visible_savings_rate * 100, 1),
                "true_rate_pct": round(true_savings_rate * 100, 1),
                "monthly_payroll_deferral": round(monthly_payroll_deferral, 2),
                "uses_true_rate": monthly_payroll_deferral > 0,
            },
            "debt": {
                "score": round(debt_score, 1),
                "value": round(debt_ratio * 100, 1),
                "label": "debt-to-assets %",
                "weight": weights["debt"],
            },
            "budget": {
                "score": None if budget_score is None else round(budget_score, 1),
                # Share of budget lines on or under their day-of-month pace.
                "value": None if adherence is None else adherence["value"],
                "label": "budget adherence",
                "weight": round(weights["budget"], 4),
                "available": adherence is not None,
                "lines": None if adherence is None else adherence["lines"],
                "on_pace": None if adherence is None else adherence["on_pace"],
                "elapsed_pct": None if adherence is None else adherence["elapsed_pct"],
            },
        },
        "context": {
            "current_cash": round(pure_cash, 2),
            "taxable_brokerage": round(taxable_brokerage, 2),
            "available_runway": round(available_runway, 2),
            "monthly_inflow": round(monthly_inflow, 2),
            "monthly_outflow": round(monthly_outflow, 2),
            "total_assets": round(assets, 2),
            "total_liabilities": round(liabilities, 2),
        },
    }


@router.get("/insights")
def get_insights(
    limit: int = Query(default=5, ge=1, le=10),
    db: Session = Depends(get_db),
) -> InsightsResponse:
    """Generate up to N insight cards from recent spending anomalies.

    Returns three signal types:
      1. Category spending up vs trailing baseline
      2. First-time merchants in the last 14 days
      3. Unusually large single transactions at a merchant
    """
    today = date.today()
    cards: list[InsightCard] = []

    # Signal 1: Category spending up vs trailing 3-mo average
    # Current month-to-date vs avg of same fraction-of-month in last 3 calendar months
    mtd_start = date(today.year, today.month, 1)
    days_in_month = (date(today.year, today.month + 1, 1) if today.month < 12
                     else date(today.year + 1, 1, 1)) - mtd_start
    days_elapsed = (today - mtd_start).days + 1
    fraction_of_month = days_elapsed / days_in_month.days

    # Gather current MTD spending by category
    cur_txns = db.query(Transaction).filter(
        Transaction.date >= mtd_start,
        Transaction.date <= today,
        Transaction.amount > 0,
        Transaction.is_transfer.is_(False),
    ).all()

    # Split-aware: attribute each split to its own category so the
    # anomaly signal doesn't over-credit the parent's category.
    cur_by_cat: dict[str, float] = defaultdict(float)
    for line in expand(cur_txns):
        if line.amount > 0:
            cur_by_cat[line.category or "Uncategorized"] += line.amount

    # Gather the same fraction of the last 3 calendar months for baseline
    baseline_by_cat: dict[str, list[float]] = defaultdict(list)
    for offset in range(1, 4):
        # Compute month/year offset
        m = today.month - offset
        y = today.year
        while m <= 0:
            m += 12
            y -= 1
        m_start = date(y, m, 1)
        m_end = date(y, m + 1, 1) if m < 12 else date(y + 1, 1, 1)
        m_days = (m_end - m_start).days
        # Same fraction of the month
        cutoff = m_start + timedelta(days=int(m_days * fraction_of_month))

        m_txns = db.query(Transaction).filter(
            Transaction.date >= m_start,
            Transaction.date <= cutoff,
            Transaction.amount > 0,
            Transaction.is_transfer.is_(False),
        ).all()

        m_by_cat: dict[str, float] = defaultdict(float)
        for line in expand(m_txns):
            if line.amount > 0:
                m_by_cat[line.category or "Uncategorized"] += line.amount

        for cat, amt in m_by_cat.items():
            baseline_by_cat[cat].append(amt)

    # Check each category for anomalies
    for cat, cur_amt in cur_by_cat.items():
        if cat not in baseline_by_cat or not baseline_by_cat[cat]:
            continue
        baseline_avg = sum(baseline_by_cat[cat]) / len(baseline_by_cat[cat])
        if baseline_avg <= 0:
            continue
        # Signal fires: cur > 1.30 * baseline AND cur > $50
        if cur_amt > baseline_avg * 1.30 and cur_amt > 50:
            pct_increase = round(((cur_amt - baseline_avg) / baseline_avg) * 100, 0)
            cards.append(InsightCard(
                type="category_up",
                title=f"{cat} is up {int(pct_increase)}% this month",
                subtitle=f"${cur_amt:.2f} vs ${baseline_avg:.2f} trailing avg",
                severity="warning",
                category=cat,
                amount=cur_amt,
            ))

    # Signal 2: First-time merchants (last 14 days, amount > $50)
    # Check merchants whose first transaction is within last 14 days
    cutoff_14d = today - timedelta(days=14)

    # Get all merchants before cutoff (baseline). We only need the set of
    # DISTINCT merchant identities, so select just the two name columns
    # (not full ORM rows) — a "first time at X" check doesn't care about
    # amounts, dates, or categories. Two years of lookback is plenty to
    # decide whether a merchant is genuinely new; older history doesn't
    # change the answer and hydrating it all was the bulk of this scan.
    prior_cutoff = today - timedelta(days=730)
    prior_rows = db.query(
        Transaction.merchant_name, Transaction.name,
    ).filter(
        Transaction.date < cutoff_14d,
        Transaction.date >= prior_cutoff,
        Transaction.is_transfer.is_(False),
    ).distinct().all()
    seen_merchants: set[str] = set()
    for merchant_name, name in prior_rows:
        key = same_merchant_key(merchant_name or name)
        if key:
            seen_merchants.add(key)

    # Get recent txns and find new merchants
    recent_txns = db.query(Transaction).filter(
        Transaction.date >= cutoff_14d,
        Transaction.date <= today,
        Transaction.amount > 0,
        Transaction.is_transfer.is_(False),
    ).all()

    new_merchants: dict[str, list[Transaction]] = defaultdict(list)
    for t in recent_txns:
        norm = normalize_merchant(t.merchant_name or t.name or "")
        if norm and same_merchant_key(norm) not in seen_merchants and t.amount > 50:
            new_merchants[norm].append(t)

    # Cap at 3 new merchant cards
    for merchant, txn_list in sorted(new_merchants.items(),
                                      key=lambda x: max(t.amount for t in x[1]),
                                      reverse=True)[:3]:
        max_amt = max(t.amount for t in txn_list)
        cards.append(InsightCard(
            type="new_merchant",
            title=f"First time at {merchant}",
            subtitle=f"${max_amt:.2f} transaction",
            severity="info",
            merchant=merchant,
            amount=max_amt,
        ))

    # Signal 3: Unusually large transaction at a merchant
    # Last 14 days: if single txn > 2x median historical at that merchant
    # (must have >=3 prior txns to qualify)
    # Group historical transactions by normalized merchant. Select only
    # the columns we need (amount + the two name fields), and bound to the
    # last ~1 year: an "unusually large vs typical" signal wants the
    # RECENT spending baseline, and dragging in years-old amounts both
    # bloats the scan and skews the median toward stale prices.
    hist_cutoff = today - timedelta(days=365)
    hist_rows = db.query(
        Transaction.amount, Transaction.merchant_name, Transaction.name,
    ).filter(
        Transaction.amount > 0,
        Transaction.date >= hist_cutoff,
        # Before the window being judged, as the Weekly Digest does: a charge
        # is compared with what came before it, not with itself.
        Transaction.date < cutoff_14d,
        Transaction.is_transfer.is_(False),
    ).all()

    merchant_history: dict[str, list[float]] = defaultdict(list)
    for amount, merchant_name, name in hist_rows:
        key = same_merchant_key(merchant_name or name)
        if key:
            merchant_history[key].append(amount)

    # Check recent transactions for unusual amounts
    large_txn_cards: list[InsightCard] = []
    for t in recent_txns:
        norm = normalize_merchant(t.merchant_name or t.name or "")
        if not norm:
            continue
        # The Weekly Digest's rule: over twice the median, and above nearly
        # everything paid there before.
        from app.services.weekly_digest import is_large
        median_amt = is_large(t.amount, merchant_history.get(same_merchant_key(norm)))
        if median_amt is not None:
            large_txn_cards.append(InsightCard(
                type="large_transaction",
                title=f"Unusually large: {norm}",
                subtitle=f"${t.amount:.2f} vs ${median_amt:.2f} typical",
                severity="alert",
                merchant=norm,
                amount=t.amount,
            ))

    # Cap at 3 large transaction cards, sort by severity
    large_txn_cards.sort(key=lambda c: c.amount or 0, reverse=True)
    cards.extend(large_txn_cards[:3])

    # Signal 4: Recurring-charge anomaly — a known recurring subscription
    # whose latest charge jumped >25% above the median (price hike, plan
    # change, currency conversion, etc.). Reuses the existing recurring
    # detector's is_anomalous flag so we don't recompute.
    try:
        recurring_detail = detect_recurring(db=db)  # returns full payload
        recurring_items = recurring_detail.get("recurring", []) if isinstance(recurring_detail, dict) else []
    except (KeyError, ValueError, TypeError):
        # Narrow: only swallow shape/parse errors from the detector's
        # payload. A broad `except Exception` here previously hid the fact
        # that this signal was reading the wrong key (median_amount) and
        # silently produced zero cards forever — the feature was dead.
        recurring_items = []
    recurring_anomaly_cards: list[InsightCard] = []
    for r in recurring_items:
        if not r.get("is_anomalous"):
            continue
        latest = r.get("latest_amount") or 0
        # detect_recurring emits the typical charge as `avg_amount`
        # (:353), NOT `median_amount`. Reading the wrong key returned 0,
        # which the `median <= 0` guard below then dropped — so no
        # recurring-anomaly card ever fired.
        median = r.get("avg_amount") or 0
        if latest <= 0 or median <= 0:
            continue
        delta_pct = round(((latest - median) / median) * 100, 0)
        recurring_anomaly_cards.append(InsightCard(
            type="recurring_anomaly",
            title=f"{r.get('merchant', 'Subscription')} charged {int(delta_pct)}% more",
            subtitle=f"${latest:.2f} vs ${median:.2f} typical · {r.get('frequency', 'recurring')}",
            severity="warning",
            merchant=r.get("merchant"),
            amount=latest,
        ))
    # Show top 3 anomalies sorted by largest delta.
    recurring_anomaly_cards.sort(key=lambda c: c.amount or 0, reverse=True)
    cards.extend(recurring_anomaly_cards[:3])

    # Sort by recency/severity: category_up → large_transaction → new_merchant
    # Within each type, higher amount first
    type_order = {"category_up": 0, "large_transaction": 1, "new_merchant": 2}
    cards.sort(key=lambda c: (type_order.get(c.type, 3), -(c.amount or 0)))

    # Cap total at limit
    cards = cards[:limit]

    return InsightsResponse(cards=cards, generated_at=utcnow())


# ─── AI Narrative (optional, Ollama-backed) ─────────────────
#
# Sibling to /insights above. Same underlying signals (MTD vs trailing
# baseline, top movers, largest single transaction), but rolled into a
# single structured bundle and handed to a local LLM that writes 2-3
# paragraphs of plain English around the numbers.
#
# Three response shapes the frontend needs to handle:
#   200 {narrative, source: "ollama"|"demo", generated_at, from_cache}
#       — happy path
#   200 {narrative: null, source: "disabled", generated_at, from_cache: false}
#       — feature off
#   200 {narrative, source: "fallback", reason} — Ollama enabled but not
#       answering (daemon down, model not pulled), or its text stated a
#       figure that isn't in the bundle. The narrative is describe()'s fixed
#       wording over the same figures. Never a 503: an optional local
#       daemon being off is an ordinary state.
#
# Demo mode ALWAYS returns insights_narrative.describe(), fixed wording
# around the demo's own figures, even if Ollama is enabled and reachable:
# it is instant, it works on a machine without Ollama, and it agrees with
# the tiles next to it.
#
# Caching: a single-entry, in-process, date-keyed cache. Once-per-day
# TTL is the right default for this kind of qualitative summary —
# refreshing on every Dashboard mount would be 5-15s of wasted local
# inference for output that almost never changes within a day. Manual
# `?refresh=true` lets the user force a regen after a Plaid sync. The
# cache is dropped on backend restart, which is fine — restarts are
# rare in steady state, and a fresh narrative on first load after a
# restart is a feature, not a bug. Demo + disabled paths skip the
# cache entirely (they're already instant).
_NARRATIVE_CACHE: dict[str, dict] = {}  # key: ISO date, value: response dict


def _sse_frame(payload: dict) -> str:
    """SSE wire format helper — same shape as chat.py's _sse(). Kept
    duplicated here so the narrative module has no router-to-router
    import dependency."""
    import json as _json
    return f"data: {_json.dumps(payload)}\n\n"


@router.get("/narrative")
def get_narrative(
    request: Request,
    db: Session = Depends(get_db),
    refresh: bool = Query(default=False, description="Bypass the daily cache and force a fresh LLM call"),
    stream: bool = Query(default=False, description="When true, return Server-Sent Events instead of JSON. Used by the AINarrative card to render tokens as they arrive — same wall-clock time, far better perceived latency. Streaming bypasses the cache (the point is to see the model write live); non-streaming still hits cache."),
):
    """Plain-English summary of this month's finances for the Dashboard.

    Two response modes via the `stream` query param:
      - stream=false (default): single JSON body, cache-aware. This is
        what the daily-cached card uses on subsequent visits — instant
        return of yesterday's text without re-running the model.
      - stream=true: Server-Sent Events. Bypasses the cache (the whole
        point is watching the model write). Frontend uses this for
        the "Refresh" button and for the first-of-day generation.

    Demo mode and disabled mode also stream when `stream=true`, but
    emit the entire text in one delta frame so the frontend code path
    is uniform. Demo never caches; disabled never reaches the LLM.
    """
    is_demo = _is_demo_request(request)
    now_iso = utcnow().isoformat() + "Z"

    if is_demo:
        narrative = describe(build_insights_bundle(db))
        meta = {
            "source": "demo", "model": None,
            "generated_at": now_iso, "from_cache": False,
        }
        if stream:
            def _gen():
                yield _sse_frame({"meta": meta})
                yield _sse_frame({"delta": narrative})
                yield _sse_frame({"done": True})
            return StreamingResponse(_gen(), media_type="text/event-stream")
        return {"narrative": narrative, **meta}

    if not settings.LLM_ENABLED:
        meta = {
            "source": "disabled", "model": None,
            "generated_at": now_iso, "from_cache": False,
        }
        if stream:
            def _gen():
                yield _sse_frame({"meta": meta})
                yield _sse_frame({"done": True})
            return StreamingResponse(_gen(), media_type="text/event-stream")
        return {"narrative": None, **meta}

    today_key = date.today().isoformat()

    # Cache path is non-streaming only — there's nothing to "stream"
    # about a cached string, and bypassing the cache when streaming is
    # the right default (Refresh button always wants fresh).
    if not stream and not refresh and today_key in _NARRATIVE_CACHE:
        cached = _NARRATIVE_CACHE[today_key]
        return {**cached, "from_cache": True}

    bundle = build_insights_bundle(db)

    def _reply(result: dict):
        if stream:
            def _gen():
                yield _sse_frame({"meta": {k: v for k, v in result.items() if k != "narrative"}})
                words = result["narrative"].split(" ")
                for i in range(0, len(words), 4):
                    yield _sse_frame({"delta": (" " if i else "") + " ".join(words[i:i + 4])})
                yield _sse_frame({"done": True})
            return StreamingResponse(_gen(), media_type="text/event-stream")
        return result

    def _computed(reason: str):
        # The same figures in fixed wording. Ollama asleep / not started /
        # model not pulled is an ordinary state for an optional local daemon,
        # so the card still says something true instead of showing an error.
        # Not cached: the next load tries the model again.
        return _reply({"narrative": describe(bundle), "source": "fallback", "reason": reason,
                       "model": None, "generated_at": now_iso, "from_cache": False})

    from app.services import grounding
    from app.services.llm_ollama import ready_client
    client = ready_client()
    if client is None:
        return _computed("model_unavailable")

    # Write, CHECK, then show. The model's text is generated in full and every
    # figure in it is compared with the bundle before any of it is sent or
    # cached; raw tokens are never streamed, because a wrong number that is
    # already on screen (and then cached for the day) can't be taken back.
    try:
        text = (client.complete(SYSTEM_PROMPT, build_user_prompt(bundle)) or "").strip()
    except LLMUnavailable:
        return _computed("model_unavailable")
    allowed = grounding.all_numbers(json.loads(bundle.as_prompt_json()))
    ok, why = grounding.check(text, allowed) if text else (False, "empty")
    if not ok:
        import logging
        logging.getLogger(__name__).info("dashboard narrative withheld (ungrounded: %s)", why)
        return _computed("unverified")

    result = {"narrative": text, "source": "ollama", "model": settings.LLM_MODEL,
              "generated_at": now_iso, "from_cache": False}

    # Replace the whole cache (single-entry, date-keyed). This auto-
    # evicts yesterday's entry when today's first request lands —
    # no separate cleanup needed.
    _NARRATIVE_CACHE.clear()
    _NARRATIVE_CACHE[today_key] = result
    return _reply(result)


# ─── CSV Export ──────────────────────────────────────────────
@router.get("/export")
def export_csv(
    start_date: Optional[date] = None,
    end_date: Optional[date] = None,
    account_id: Optional[int] = None,
    category: Optional[str] = None,
    business_id: Optional[int] = None,
    db: Session = Depends(get_db),
):
    """Export transactions as CSV for tax prep or record keeping.
    Now respects the same filters available on the Transactions page —
    account / category / business — so the user can download a slice
    that matches what they see in the UI."""
    query = db.query(Transaction).order_by(Transaction.date.desc())
    if start_date:
        query = query.filter(Transaction.date >= start_date)
    if end_date:
        query = query.filter(Transaction.date <= end_date)
    if account_id:
        query = query.filter(Transaction.account_id == account_id)
    if business_id:
        query = query.filter(Transaction.business_id == business_id)
    if category:
        query = query.filter(
            (Transaction.custom_category == category) | (Transaction.category == category)
        )

    txns = query.all()

    # Build account lookup
    accounts = {a.id: a for a in db.query(Account).all()}

    output = io.StringIO()
    writer = csv.writer(output)
    writer.writerow(["Date", "Description", "Merchant", "Category", "Account", "Account Type", "Amount", "Currency"])

    for t in txns:
        acct = accounts.get(t.account_id)
        writer.writerow([
            t.date.isoformat() if hasattr(t.date, 'isoformat') else str(t.date),
            t.name,
            t.merchant_name or "",
            t.custom_category or t.category or "Uncategorized",
            acct.name if acct else "",
            acct.type if acct else "",
            t.amount,
            t.currency or "USD",
        ])

    output.seek(0)
    filename = f"tuskledger_transactions"
    if start_date:
        filename += f"_{start_date}"
    if end_date:
        filename += f"_to_{end_date}"
    filename += ".csv"

    return StreamingResponse(
        iter([output.getvalue()]),
        media_type="text/csv",
        headers={"Content-Disposition": f"attachment; filename={filename}"},
    )


# ─── Year-over-Year Comparison ──────────────────────────────
@router.get("/year-over-year")
def year_over_year_comparison(
    month: int = Query(..., ge=1, le=12),
    year: int = Query(...),
    db: Session = Depends(get_db),
):
    """Compare spending breakdown for a given month vs same month one year prior."""

    def get_month_data(target_month: int, target_year: int):
        """Fetch transactions for a specific month, aggregate by category."""
        start = date(target_year, target_month, 1)
        # Last day of month
        if target_month == 12:
            end = date(target_year + 1, 1, 1) - timedelta(days=1)
        else:
            end = date(target_year, target_month + 1, 1) - timedelta(days=1)

        txns = (
            db.query(Transaction)
            .filter(
                Transaction.date >= start,
                Transaction.date <= end,
                Transaction.is_transfer.is_(False),
            )
            .all()
        )

        # Expand splits so each split category gets attributed correctly
        lines = list(expand(txns))
        
        categories = defaultdict(float)
        total_spending = 0.0
        total_income = 0.0
        
        for line in lines:
            friendly_cat = map_plaid_category(line.category) or line.category
            if line.amount >= 0 or line.is_refund:
                # Spend, or a refund netting against its category.
                categories[friendly_cat] += line.amount
                total_spending += line.amount
            else:
                # Income is negative in the system
                categories[friendly_cat] += abs(line.amount)
                total_income += abs(line.amount)
        
        return {
            "month": target_month,
            "year": target_year,
            "total_spending": round(total_spending, 2),
            "total_income": round(total_income, 2),
            "net": round(total_income - total_spending, 2),
            "categories": [
                {"category": cat, "amount": round(amt, 2)}
                for cat, amt in sorted(categories.items(), key=lambda x: x[1], reverse=True)
            ],
        }
    
    current = get_month_data(month, year)
    prior = get_month_data(month, year - 1)
    
    # Calculate deltas
    def safe_pct(current_val, prior_val):
        if prior_val == 0:
            return 0.0 if current_val == 0 else (100.0 if current_val > 0 else -100.0)
        return round(((current_val - prior_val) / abs(prior_val)) * 100, 1)
    
    deltas = {
        "spending_pct": safe_pct(current["total_spending"], prior["total_spending"]),
        "income_pct": safe_pct(current["total_income"], prior["total_income"]),
        "net_pct": safe_pct(current["net"], prior["net"]),
        "by_category": [],
    }
    
    # Category-by-category deltas
    all_cats = set()
    for cat_data in current["categories"] + prior["categories"]:
        all_cats.add(cat_data["category"])
    
    for cat in sorted(all_cats):
        current_amt = next((c["amount"] for c in current["categories"] if c["category"] == cat), 0.0)
        prior_amt = next((c["amount"] for c in prior["categories"] if c["category"] == cat), 0.0)
        delta_pct = safe_pct(current_amt, prior_amt)
        deltas["by_category"].append({
            "category": cat,
            "current": current_amt,
            "prior": prior_amt,
            "delta_pct": delta_pct,
        })
    
    return {
        "current": current,
        "prior": prior,
        "deltas": deltas,
    }


# ─── Cash Flow Calendar ────────────────────────────────────
@router.get("/cashflow-calendar")
def cashflow_calendar(
    days: int = Query(default=30, le=180),
    db: Session = Depends(get_db),
):
    """Return expected cash events (bills/paychecks) for the next N days."""
    today = date.today()
    
    # Reuse detect_recurring logic to find all recurring transactions with next_expected dates
    cutoff = today - timedelta(days=365)
    txns = (
        db.query(Transaction)
        .filter(
            Transaction.date >= cutoff,
            Transaction.is_transfer.is_(False),
        )
        .order_by(Transaction.date)
        .all()
    )
    
    # Shared services/recurring detector, normalized-merchant grouping
    # (same key detect_recurring uses, so calendar and the recurring page
    # agree on what a merchant is).
    def _cal_key(t):
        raw = (t.merchant_name or t.name or "Unknown").strip()
        return normalize_merchant(raw) or raw

    # Extract recurring events
    events = []
    # Paydays come from the household pay model (see cash_flow_forecast).
    from app.services.pay_schedule import income_projection
    paychecks = income_projection(db, today, today + timedelta(days=days))
    for ev in paychecks.events:
        events.append({
            "date": ev["date"].isoformat(),
            "type": "income",
            "merchant": ev["label"],
            "amount": round(ev["amount"], 2),
            "confidence": 0.95,
        })
    for stream in detect_streams(txns, merchant_key=_cal_key):
        if paychecks.covers(stream):
            continue
        merchant = stream.merchant
        txn_list = stream.txns
        is_income = stream.is_income
        median_amount = stream.median_amount
        median_interval = stream.median_interval

        # Compute next expected date(s). Income on a fitted pay calendar
        # emits EVERY payday in the window (two earners → four paydays a
        # month); other streams keep the single last + interval projection.
        last_date = stream.last_date
        if stream.schedule is not None:
            next_dates = stream.next_dates(today, today + timedelta(days=days))
        else:
            next_dates = [last_date + timedelta(days=int(median_interval))]

        for next_date in next_dates:
            # Only include if within the lookahead window
            if next_date >= today and (next_date - today).days <= days:
                # Compute confidence based on historical occurrences
                if len(txn_list) >= 6:
                    confidence = 0.95
                elif len(txn_list) >= 3:
                    confidence = 0.70
                else:
                    confidence = 0.50
            
                events.append({
                    "date": next_date.isoformat(),
                    "type": "income" if is_income else "expense",
                    "merchant": merchant,
                    "amount": round(abs(median_amount), 2),
                    "confidence": confidence,
                })
    
    # Sort by date
    events.sort(key=lambda e: e["date"])
    
    # Compute summary
    total_income = sum(e["amount"] for e in events if e["type"] == "income")
    total_expenses = sum(e["amount"] for e in events if e["type"] == "expense")
    
    # Starting cash balance — sum of all depository accounts. Used by
    # the frontend to compute a running daily balance through the
    # forecast window so the user can see which day they hit a low
    # point or risk an overdraft. Same definition as cash-flow-health
    # for the cash portion (taxable brokerage isn't included here
    # because the calendar is about checking/savings cash flow, not
    # available emergency runway).
    starting_cash = sum(
        float(a.current_balance or 0)
        for a in db.query(Account).filter(Account.type == "depository", Account.status != "closed").all()
    )

    return {
        "as_of": today.isoformat(),
        "days_ahead": days,
        "events": events,
        "starting_cash": round(starting_cash, 2),
        "summary": {
            "total_expected_income": round(total_income, 2),
            "total_expected_expenses": round(total_expenses, 2),
            "net": round(total_income - total_expenses, 2),
        },
    }


# ─── Net Worth Projection ──────────────────────────────────
@router.get("/networth-projection")
def networth_projection(
    months: int = Query(default=12, ge=1, le=60),
    db: Session = Depends(get_db),
):
    """Project net worth forward based on historical trend."""
    today = date.today()
    
    # Pull last 90 days of snapshots
    cutoff = today - timedelta(days=90)
    snapshots = (
        db.query(NetWorthSnapshot)
        .filter(NetWorthSnapshot.date >= cutoff)
        .order_by(NetWorthSnapshot.date)
        .all()
    )
    
    if len(snapshots) < 2:
        # Need at least 2 data points to draw any kind of trend line.
        return {
            "historical": [],
            "projected": [],
            "monthly_pace": None,
            "confidence": "low",
            "reason": "Need at least 2 net-worth snapshots to project. Wait for the next sync.",
        }

    # Downsample to monthly by picking last snapshot of each month
    historical_data = []
    current_month = None
    last_of_month = None

    for snap in snapshots:
        snap_month = (snap.date.year, snap.date.month)
        if snap_month != current_month:
            if last_of_month:
                historical_data.append(last_of_month)
            current_month = snap_month
            last_of_month = snap
        else:
            last_of_month = snap

    if last_of_month:
        historical_data.append(last_of_month)

    # Compute average monthly delta. Two paths:
    #   - Multi-month history (>=2 monthly buckets): use month-over-month
    #     deltas — most stable signal, smooths out daily noise.
    #   - Sub-month history but at least 14 days: fall back to daily
    #     pace × 30. Less stable, "low" confidence.
    #   - Less than 14 days: refuse with a reason. Earlier snapshots
    #     during account onboarding (when not all institutions have
    #     synced yet) skew daily pace by orders of magnitude — a
    #     newly-linked account flipping from $0 to $200k in two days
    #     would project +$3M/month, which is worse than no projection.
    if len(historical_data) >= 2:
        first_nw = historical_data[0].net_worth or 0.0
        last_nw = historical_data[-1].net_worth or 0.0
        num_months = len(historical_data) - 1
        monthly_pace = (last_nw - first_nw) / num_months if num_months > 0 else 0.0
    else:
        first_snap = snapshots[0]
        last_snap = snapshots[-1]
        days_span = (last_snap.date - first_snap.date).days
        if days_span < 14:
            return {
                "historical": [],
                "projected": [],
                "monthly_pace": None,
                "confidence": "low",
                "reason": (
                    f"Only {days_span} day{'s' if days_span != 1 else ''} of net-worth history. "
                    "Need at least 14 days for a meaningful projection — early snapshots during "
                    "account onboarding (before all institutions have synced) would skew the trend."
                ),
            }
        first_nw = first_snap.net_worth or 0.0
        last_nw = last_snap.net_worth or 0.0
        daily_pace = (last_nw - first_nw) / days_span
        monthly_pace = daily_pace * 30
        # We only have one month "bucket" — record it so the historical
        # array still has something for the frontend to anchor on.
        historical_data = [last_snap]
    
    # Determine confidence based on data quality
    if len(snapshots) >= 60:
        confidence = "high"
    elif len(snapshots) >= 30:
        confidence = "medium"
    else:
        confidence = "low"
    
    # Return historical as array of {date, net_worth}
    historical = [
        {"date": snap.date.isoformat(), "net_worth": round(snap.net_worth or 0.0, 2)}
        for snap in historical_data
    ]
    
    # Project forward N months
    projected = []
    last_date = historical_data[-1].date
    last_nw = historical_data[-1].net_worth or 0.0
    
    for i in range(1, months + 1):
        # Add months to last_date
        proj_month = last_date.month + i
        proj_year = last_date.year + ((proj_month - 1) // 12)
        proj_month = ((proj_month - 1) % 12) + 1
        
        # Use last day of month
        if proj_month == 12:
            proj_date = date(proj_year + 1, 1, 1) - timedelta(days=1)
        else:
            proj_date = date(proj_year, proj_month + 1, 1) - timedelta(days=1)
        
        proj_nw = last_nw + (monthly_pace * i)
        projected.append({
            "date": proj_date.isoformat(),
            "net_worth": round(proj_nw, 2),
            "is_projection": True,
        })
    
    return {
        "historical": historical,
        "projected": projected,
        "monthly_pace": round(monthly_pace, 2),
        "confidence": confidence,
    }


# ─── HSA Contribution Tracker ───────────────────────────────────────
# Helps avoid leaving HSA tax savings on the table — a common pattern
# where a family-HDHP HSA is funded only via employer contribution and
# the personal-side gap goes unfunded all year, costing real federal +
# state tax savings. Frontend stores per-account YTD contributions in
# localStorage; this endpoint just returns the IRS limits and the list
# of detected HSA accounts so the UI has a single source of truth.

@router.get("/hsa-status")
def hsa_status(
    # Default is resolved INSIDE the handler, not here: a Query default is
    # evaluated once at import time, so `date.today().year` would freeze to
    # whatever year the process started in and a long-running backend would
    # serve last year's limits after New Year. None → resolve per-request.
    year: Optional[int] = Query(default=None, ge=2024, le=2030),
    db: Session = Depends(get_db),
):
    """Return HSA accounts in the system + IRS contribution limits for
    the given tax year. The frontend overlays per-account YTD
    contribution amounts (from localStorage) and computes the remaining
    headroom + dollarized tax savings.

    HSA detection is liberal — matches subtype='hsa' OR name containing
    'HSA' (case-insensitive) so it catches both Plaid-synced accounts
    and manual entries. Tighten if false positives become a problem.
    """
    year = year or date.today().year
    hsas = (
        db.query(Account)
        .filter(
            (Account.subtype.ilike("%hsa%")) | (Account.name.ilike("%hsa%"))
        )
        .filter(Account.status != "closed")
        .all()
    )
    # HSA contribution deadline = federal tax-filing deadline of the
    # following year. For prior tax years where the deadline has passed,
    # this is informational only.
    deadline = date(year + 1, 4, 15)
    days_remaining = max(0, (deadline - date.today()).days)
    return {
        "year": year,
        "limits": {
            "self": hsa_limit(year, "self"),
            "family": hsa_limit(year, "family"),
            "self_55_plus": hsa_limit(year, "self", age=55),
            "family_55_plus": hsa_limit(year, "family", age=55),
            "catch_up_55_plus": HSA_LIMITS.get(
                year, HSA_LIMITS[max(HSA_LIMITS.keys())]
            )["catch_up_55_plus"],
        },
        "deadline": deadline.isoformat(),
        "days_remaining": days_remaining,
        "accounts": [
            {
                "id": a.id,
                "name": a.custom_name or a.name,
                "current_balance": a.current_balance,
                "institution_name": a.institution_name,
                "subtype": a.subtype,
            }
            for a in hsas
        ],
    }
