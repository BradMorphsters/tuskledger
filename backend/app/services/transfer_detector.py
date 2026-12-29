"""Detect account-to-account transfers and credit-card / loan payments.

Runs after each sync (and can be invoked manually as a one-off backfill).
Flags transactions with ``is_transfer = True`` so they don't count as
spending or income in aggregations.

Two strategies combined:

1. **Pair matching** — the canonical internal transfer: an outflow on one
   account paired with an inflow on another account within ±3 days, same
   absolute amount. Catches things like "Internal Transfer from
   Checking → Loan" when both accounts are linked in Tusk Ledger.

2. **Issuer patterns** — catches outflows to external credit cards and
   loan servicers where we don't see the other side (Apple Card, Chase
   CC autopay, Dept of Education). Uses
   ``merchant_normalizer.classify()``; anything labeled cc_payment /
   loan_payment / internal_transfer gets flagged.

A linked loan account is the exception to pair matching: it posts its own
copy of each payment. Only that copy is flagged; the payment leaving
checking stays spending, the same as for a loan that isn't linked. Other
inflows on a loan account (escrow entries, for example) aren't money
received, so they are flagged too. See ``_mark_loan_account_inflows``.

Idempotent: already-flagged transactions are skipped, and the detector
can be rerun safely.
"""
from __future__ import annotations

import datetime
import logging
from typing import Iterable

from sqlalchemy.orm import Session

from app.models import Account, Transaction, TransferRule
from app.services.merchant_normalizer import classify
from app.utils import utcnow

log = logging.getLogger(__name__)


# How far apart (in days) two paired transactions may be dated.
# 3 days covers weekend settlement delays on ACH transfers.
_PAIR_DAY_WINDOW = 3

# Amounts within this many dollars are treated as equal for pairing.
# (Plaid sometimes reports fees on one side; we keep this tight to avoid
# spurious pairings.)
_PAIR_AMOUNT_EPSILON = 0.01

# Issuer-pattern classifications that indicate a non-spending transaction.
#
# Notably absent: 'loan_payment'. Mortgage / auto loan / student loan
# payments ARE real cash outflows even though the principal portion pays
# down a liability — the original loan disbursement wasn't tracked as a
# transaction, so the monthly payment is the only cash-flow record we
# have. Counting it as spending tells the honest story for budgeting and
# the cash-flow forecast.
#
# CC payments stay flagged because the spending was already counted at
# point-of-sale (Costco, Amazon, etc.) — flagging the CC autopay too
# would double-count. Same logic for internal_transfer and
# brokerage_transfer: both sides of the move are accounts you own.
_TRANSFER_KINDS = {"cc_payment", "internal_transfer", "brokerage_transfer"}

# Categories that Plaid / importers hand to the inflow side of a transfer.
# When a row with one of these gets flagged, its displayed category is
# rewritten to "Transfer" — otherwise a CC autopay credit or an
# account-to-account deposit keeps sitting in the Income category list
# (and its drill-down) even though every total already excludes it.
_INCOME_LIKE_CATEGORIES = {"Income"}


# Paying down a revolving line moves money between your own accounts (the
# spending was counted when the line was drawn), so it still pairs as a
# transfer. Every other loan type is an installment payment: spending.
_REVOLVING_LOAN_SUBTYPES = {"home equity", "line of credit"}


def _loan_accounts(db: Session) -> dict[int, bool]:
    """{loan account id: True when its payments count as spending}."""
    rows = db.query(Account.id, Account.subtype).filter(Account.type == "loan").all()
    return {
        acct_id: (subtype or "").lower() not in _REVOLVING_LOAN_SUBTYPES
        for acct_id, subtype in rows
    }


def _flag(t: Transaction) -> None:
    """Mark one transaction as a transfer and fix its displayed category.

    Only rows whose *effective* category is income-like are re-labelled,
    and only via custom_category (the source `category` stays as the bank
    reported it). A user who later un-flags the row can pick any category
    back; a row the user has already categorised themselves — anything
    other than Income — is left alone.
    """
    t.is_transfer = True
    effective = t.custom_category or t.category
    if effective in _INCOME_LIKE_CATEGORIES:
        t.custom_category = "Transfer"


def detect_transfers(db: Session, *, reset: bool = False) -> dict:
    """Flag transfers across all transactions. Returns counts for reporting.

    Pass `reset=True` to clear all existing is_transfer flags before
    re-running. That's needed when the classification rules change (e.g.
    if a kind that used to be in _TRANSFER_KINDS is no longer there) —
    the normal incremental run only ADDS the flag, never removes it,
    so an old classification would otherwise stick around.
    """
    if reset:
        cleared = (
            db.query(Transaction)
            .filter(Transaction.is_transfer.is_(True))
            .update(
                {
                    Transaction.is_transfer: False,
                    # bulk UPDATE bypasses onupdate; mobile sync needs the bump
                    Transaction.updated_at: utcnow(),
                },
                synchronize_session=False,
            )
        )
        log.info("transfer detector: reset cleared %d existing flags", cleared)
        db.commit()

    pair_count = _mark_paired_transfers(db)
    # After pairing, so a HELOC payment can still find its other side.
    loan_count = _mark_loan_account_inflows(db)
    pattern_count = _mark_pattern_transfers(db)
    db.commit()
    # Transfer status feeds the refund flag (a transfer is never a refund),
    # so refunds are recomputed right after — one place, every code path.
    from app.services.refund_detector import detect_refunds
    detect_refunds(db)
    total = (
        db.query(Transaction).filter(Transaction.is_transfer.is_(True)).count()
    )
    log.info(
        "transfer detector: paired=%d, loan_side=%d, pattern=%d, total_flagged=%d",
        pair_count, loan_count, pattern_count, total,
    )
    return {
        "paired_marked": pair_count,
        "loan_side_marked": loan_count,
        "pattern_marked": pattern_count,
        "total_flagged": total,
        "reset": reset,
    }


def _mark_paired_transfers(db: Session) -> int:
    """Pair outflow + inflow on different accounts, same |amount|, within window.

    Only considers transactions that aren't already flagged. A single
    transaction can pair with at most one other; we greedily take the
    closest-in-date candidate when multiple match.
    """
    # Pull candidate set once. For a local personal-finance DB this stays
    # small (thousands, not millions).
    unflagged = (
        db.query(Transaction)
        .filter(Transaction.is_transfer.is_(False))
        .order_by(Transaction.date.asc(), Transaction.id.asc())
        .all()
    )

    # Index by (abs_amount_cents, account_id, is_outflow) so pair lookup
    # is cheap. Using integer cents avoids float-equality headaches.
    by_signature: dict[tuple[int, int, bool], list[Transaction]] = {}
    for t in unflagged:
        cents = round(abs(t.amount or 0.0) * 100)
        is_outflow = (t.amount or 0.0) > 0
        key = (cents, t.account_id, is_outflow)
        by_signature.setdefault(key, []).append(t)

    loan_accounts = _loan_accounts(db)
    matched_ids: set[int] = set()
    flagged = 0

    for t in unflagged:
        if t.id in matched_ids:
            continue
        cents = round(abs(t.amount or 0.0) * 100)
        if cents == 0:
            continue  # $0 transactions are never transfers.
        is_outflow = (t.amount or 0.0) > 0

        # Look for the opposite-sign, different-account counterparty.
        # Scan all other accounts that have the same cent value with
        # opposite direction.
        candidates: list[Transaction] = []
        for (c_cents, c_acct, c_outflow), txns in by_signature.items():
            if c_cents != cents:
                continue
            if c_acct == t.account_id:
                continue
            if c_outflow == is_outflow:
                continue
            for candidate in txns:
                if candidate.id in matched_ids or candidate.id == t.id:
                    continue
                if abs((candidate.date - t.date).days) > _PAIR_DAY_WINDOW:
                    continue
                candidates.append(candidate)

        if not candidates:
            continue

        # Prefer the closest-in-date match. Ties broken by lower id for
        # determinism.
        candidates.sort(key=lambda c: (abs((c.date - t.date).days), c.id))
        partner = candidates[0]

        outflow, inflow = (t, partner) if is_outflow else (partner, t)
        _flag(inflow)
        flagged += 1
        # A payment to a linked mortgage/auto/student loan stays spending.
        if not loan_accounts.get(inflow.account_id, False):
            _flag(outflow)
            flagged += 1
        matched_ids.add(t.id)
        matched_ids.add(partner.id)

    return flagged  # each side counted separately for the report


def _mark_loan_account_inflows(db: Session) -> int:
    """Flag every remaining inflow on a loan account.

    Money "in" on a loan is the lender's bookkeeping: the other side of a
    payment, or an escrow disbursement such as "PROPERTY TAX PMT". Left alone,
    it counts as income, or as a refund that lowers spending.
    """
    loan_ids = list(_loan_accounts(db))
    if not loan_ids:
        return 0
    rows = (
        db.query(Transaction)
        .filter(
            Transaction.account_id.in_(loan_ids),
            Transaction.amount < 0,
            Transaction.is_transfer.is_(False),
        )
        .all()
    )
    for t in rows:
        _flag(t)
    return len(rows)


def _mark_pattern_transfers(db: Session) -> int:
    """Flag transactions whose merchant name matches a known CC / loan pattern.

    Runs over all not-yet-flagged transactions (paired ones were handled
    by the previous pass). Inflows matching a CC-payment pattern are
    also flagged — e.g. "AUTOMATIC PAYMENT - THANK" confirmation deposits.
    """
    unflagged: Iterable[Transaction] = (
        db.query(Transaction).filter(Transaction.is_transfer.is_(False)).all()
    )
    # User-defined payee patterns (services/… TransferRule): the money the
    # built-in issuer rules can't know about — an external savings account,
    # an unlinked brokerage. Lower-cased substrings, same matching as
    # category rules.
    user_patterns = [r.pattern.lower() for r in db.query(TransferRule).all()]
    flagged = 0
    for t in unflagged:
        # Check BOTH the cleaned merchant_name and the raw bank description —
        # Plaid often gives a tidy merchant_name like "Apple Card" while the
        # raw `name` field carries the richer "WITHDRAWAL APPLECARD GSBANK…"
        # string. Either one matching is enough to flag.
        combined = f"{t.merchant_name or ''} {t.name or ''}"
        if classify(combined) in _TRANSFER_KINDS or _matches_user_rule(combined, user_patterns):
            _flag(t)
            flagged += 1
    return flagged


def _matches_user_rule(text: str, patterns: list[str]) -> bool:
    hay = text.lower()
    return any(p and p in hay for p in patterns)


def apply_transfer_rule(db: Session, pattern: str) -> int:
    """Flag every existing unflagged row matching one user pattern.
    Returns the count flagged. Used when a rule is created so history is
    fixed immediately, not at the next sync."""
    pat = pattern.lower()
    rows = db.query(Transaction).filter(Transaction.is_transfer.is_(False)).all()
    n = 0
    for t in rows:
        if _matches_user_rule(f"{t.merchant_name or ''} {t.name or ''}", [pat]):
            _flag(t)
            t.updated_at = utcnow()
            n += 1
    db.commit()
    from app.services.refund_detector import detect_refunds
    detect_refunds(db)
    return n
