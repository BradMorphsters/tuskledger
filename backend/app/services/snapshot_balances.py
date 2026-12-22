"""Which way each balance in a net-worth snapshot counts.

``NetWorthSnapshot.account_balances`` keeps balances as they were recorded, so
money owed on a loan or card is a positive number there. Anything that adds
those balances up has to subtract the liabilities first.
"""
from __future__ import annotations

from sqlalchemy.orm import Session

from app.models import Account, ManualAsset

ASSET_TYPES = ("depository", "investment")
LIABILITY_TYPES = ("credit", "loan")


def balance_signs(db: Session) -> dict[str, int]:
    """Snapshot key -> +1 for an asset, -1 for a liability.

    Accounts and manual entries that no longer exist are absent: nothing says
    which side they were on.
    """
    signs: dict[str, int] = {}
    for account_id, kind in db.query(Account.id, Account.type):
        if kind in ASSET_TYPES:
            signs[str(account_id)] = 1
        elif kind in LIABILITY_TYPES:
            signs[str(account_id)] = -1
    for asset_id, side in db.query(ManualAsset.id, ManualAsset.side):
        signs[f"manual:{asset_id}"] = -1 if side == "liability" else 1
    return signs


def net_contributions(balances: dict | None, signs: dict[str, int]) -> dict[str, float]:
    """Each known balance as its share of net worth: debts negative, credits positive."""
    return {k: signs[k] * float(v or 0) for k, v in (balances or {}).items() if k in signs}
