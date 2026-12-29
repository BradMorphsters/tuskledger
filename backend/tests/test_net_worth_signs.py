"""Net worth subtracts what is owed and adds back what was overpaid. Fictional data."""
from __future__ import annotations

import datetime as dt
import re
from pathlib import Path

import pytest
from sqlalchemy import text

from app.models import ManualAsset, NetWorthSnapshot
from app.services import chat_prompts
from app.services.sync_service import take_net_worth_snapshot

TODAY = dt.date(2026, 6, 30)


def _liability(db, factory, kind, balance):
    if kind == "manual":
        db.add(ManualAsset(name="Loan", side="liability", type="personal_loan",
                           current_value=balance, value_as_of=TODAY))
    else:
        factory.account(name="Debt", type=kind, subtype=kind, current_balance=balance)
    db.commit()


@pytest.mark.parametrize("kind", ["loan", "credit", "manual"])
@pytest.mark.parametrize("balance, owed, net", [(300.0, 300.0, 700.0), (0.0, 0.0, 1000.0), (-50.0, -50.0, 1050.0)])
def test_snapshot_signs(db, factory, kind, balance, owed, net):
    factory.account(name="Checking", type="depository", subtype="checking", current_balance=1000.0)
    _liability(db, factory, kind, balance)
    take_net_worth_snapshot(db)
    (snap,) = db.query(NetWorthSnapshot).all()
    assert (snap.total_assets, snap.total_liabilities, snap.net_worth) == (1000.0, owed, net)


PHONE_QUERIES = Path(__file__).resolve().parents[2] / "mobile" / "src" / "db" / "queries.ts"


@pytest.mark.skipif(not PHONE_QUERIES.exists(), reason="phone app not checked out")
def test_the_phone_agrees_to_the_cent(db, factory):
    """Runs the phone's own netWorth() SQL on the same rows."""
    for kind, balance in (("depository", 1000.10), ("investment", 250.05), ("loan", 300.33),
                          ("loan", -50.02), ("credit", -20.01), ("credit", 75.40)):
        factory.account(name=kind, type=kind, subtype=kind, current_balance=balance)
    for side, value in (("asset", 5000.0), ("liability", 400.25), ("liability", -10.5)):
        db.add(ManualAsset(name=side, side=side, type="other", current_value=value, value_as_of=TODAY))
    db.commit()
    take_net_worth_snapshot(db)
    (snap,) = db.query(NetWorthSnapshot).all()

    body = PHONE_QUERIES.read_text(encoding="utf-8").split("export async function netWorth()")[1].split("\n}\n")[0]
    sums = [db.execute(text(sql)).one() for sql in re.findall(r"`(SELECT.*?)`", body, re.S)]
    assert len(sums) == 2
    assets, owed = (sum(row[i] for row in sums) for i in (0, 1))
    assert (snap.total_assets, snap.total_liabilities, snap.net_worth) == pytest.approx((assets, owed, assets - owed))
    assert round(snap.net_worth, 2) == 5554.70


def _history(db, factory):
    """Checking stays put while a loan goes from 100 owed to 50 overpaid."""
    chk = factory.account(name="Checking", type="depository", subtype="checking", current_balance=1000.0)
    loan = factory.account(name="Loan", type="loan", subtype="auto", current_balance=-50.0)
    for day, owed in ((TODAY - dt.timedelta(days=40), 100.0), (TODAY, -50.0)):
        db.add(NetWorthSnapshot(date=day, total_assets=1000.0, total_liabilities=owed, net_worth=1000.0 - owed,
                                account_balances={str(chk.id): 1000.0, str(loan.id): owed}))
    db.commit()


def test_paying_off_a_loan_raises_net_worth(db, factory):
    _history(db, factory)
    b = chat_prompts._build_net_worth_change_bundle(db, "30d", today=TODAY)
    assert b["common_baseline_total_dollars"] == 900.0 and b["common_latest_total_dollars"] == 1050.0
    assert b["change_dollars"] == 150.0


def test_deleted_accounts_are_left_out(db, factory):
    _history(db, factory)
    for snap in db.query(NetWorthSnapshot):
        snap.account_balances = {**snap.account_balances, "999999": 5000.0}
    db.commit()
    b = chat_prompts._build_net_worth_change_bundle(db, "30d", today=TODAY)
    assert b["change_dollars"] == 150.0 and b["accounts_added_since_baseline"] == 0


def test_portfolio_comparison_ignores_debts(db, factory):
    _history(db, factory)
    factory.account(name="Brokerage", type="investment", subtype="brokerage", current_balance=0.0)
    db.commit()
    b = chat_prompts._build_portfolio_status_bundle(db, "30d", today=TODAY)
    assert b["comparison"]["change_dollars"] == 0
