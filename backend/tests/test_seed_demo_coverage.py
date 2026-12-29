"""The public demo should exercise the app's features, not show empty
states. Seeds a throwaway database and checks the pieces newer features
depend on are present and consistent."""
from __future__ import annotations

import datetime
from collections import defaultdict

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.database import Base, get_db, get_real_db
from app.main import app
from app.models import (
    Account, Holding, InvestmentTransaction, ManualAsset, NetWorthSnapshot, Transaction, TransferRule,
)
from app.scripts import demo_history, seed_demo
from app.scripts.seed_demo import seed_database
from app.services.snapshot_balances import balance_signs, net_contributions


@pytest.fixture(scope="module")
def demo():
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(engine)
    db = sessionmaker(bind=engine)()
    seed_database(db)
    app.dependency_overrides[get_db] = lambda: db
    app.dependency_overrides[get_real_db] = lambda: db
    try:
        yield db, TestClient(app)
    finally:
        app.dependency_overrides.clear()
        db.close()


def test_every_demo_loan_has_terms_and_the_mortgage_splits_escrow(demo):
    db, client = demo
    s = client.get("/api/loans/summary", params={"extra": 300}).json()
    assert s["excluded"] == []
    assert s["totals"]["loan_count"] >= 4
    assert s["totals"]["monthly_escrow"] > 0
    mortgage = next(l for l in client.get("/api/loans/").json()["loans"] if l["subtype"] == "mortgage")
    assert mortgage["escrow_monthly"] > 0 and mortgage["months_remaining"] > 300
    # Student loans hold several rates, so the plan shows more than one phase.
    assert len(s["plans"]["avalanche"]["extra_phases"]) >= 3
    student = db.query(ManualAsset).filter(ManualAsset.type == "student_loan").one()
    assert len({p["rate"] for p in student.loan_tranches}) >= 3


def test_demo_has_a_closed_account_with_history(demo):
    db, _ = demo
    closed = db.query(Account).filter(Account.status == "closed").all()
    assert closed and all(a.current_balance == 0 and a.closed_at for a in closed)
    assert db.query(Transaction).filter(Transaction.account_id == closed[0].id).count() >= 3


def test_demo_has_refunds_and_a_transfer_rule(demo):
    db, _ = demo
    assert db.query(Transaction).filter(Transaction.is_refund.is_(True)).count() >= 2
    rule = db.query(TransferRule).one()
    matched = db.query(Transaction).filter(Transaction.name.ilike(f"%{rule.pattern}%")).all()
    assert matched and all(t.is_transfer for t in matched)


# ─── The history has to add up ───────────────────────────────────────────

def _snapshots(db):
    return db.query(NetWorthSnapshot).order_by(NetWorthSnapshot.date).all()


def test_net_worth_has_a_row_a_day_for_two_years_ending_at_todays_balances(demo):
    db, _ = demo
    snaps = _snapshots(db)
    assert snaps[-1].date == datetime.date.today()
    assert (snaps[-1].date - snaps[0].date).days + 1 == len(snaps) >= 730
    signs = balance_signs(db)
    for s in snaps:
        assert set(s.account_balances) == set(signs)
        assert sum(net_contributions(s.account_balances, signs).values()) == pytest.approx(s.net_worth, abs=0.05)
    for a in db.query(Account):
        assert snaps[-1].account_balances[str(a.id)] == pytest.approx(a.current_balance, abs=0.01), a.name


def test_bank_and_card_balances_move_by_their_transactions(demo):
    db, _ = demo
    snaps = _snapshots(db)
    moved = defaultdict(float)
    for t in db.query(Transaction):
        moved[t.account_id, t.date] += t.amount
    for a in db.query(Account).filter(Account.status != "closed", Account.type.in_(["depository", "credit"])):
        sign = 1 if a.type == "credit" else -1
        for before, after in zip(snaps, snaps[1:]):
            step = after.account_balances[str(a.id)] - before.account_balances[str(a.id)]
            assert step == pytest.approx(sign * moved[a.id, after.date], abs=0.02), (a.name, after.date)
        assert min(s.account_balances[str(a.id)] for s in snaps) >= 0, a.name


def test_holdings_add_up_to_their_accounts_and_match_the_trades(demo):
    db, _ = demo
    held = defaultdict(float)
    for h in db.query(Holding):
        held[h.account_id] += h.institution_value
    for a in db.query(Account).filter(Account.type == "investment"):
        assert held[a.id] == pytest.approx(a.current_balance, abs=0.10), a.name
    shares = defaultdict(float)
    for t in db.query(InvestmentTransaction).filter(InvestmentTransaction.type.in_(["buy", "sell"])):
        shares[t.account_id, t.plaid_security_id] += t.quantity
    for (account_id, security_id), quantity in shares.items():
        row = db.query(Holding).filter_by(account_id=account_id, plaid_security_id=security_id).one_or_none()
        assert (row.quantity if row else 0) == pytest.approx(quantity, abs=0.001)


@pytest.mark.parametrize("today", ["2026-01-01", "2026-02-28", "2026-03-31", "2026-07-09", "2027-06-15", "2028-02-29"])
def test_history_can_be_built_on_any_day(today, monkeypatch):
    monkeypatch.setattr(seed_demo, "TODAY", datetime.date.fromisoformat(today))
    monkeypatch.setattr(seed_demo, "CLOSED_SAVINGS_CLOSED_ON", seed_demo.TODAY - datetime.timedelta(days=42))
    h = seed_demo.make_history()
    assert h.transactions[-1].date == h.today
    assert min(h.balances["wf_checking"].values()) > 0 and min(h.balances["wf_savings"].values()) > 0
    assert min(p.quantity for ps in h.positions.values() for p in ps.values()) > 0
    for card in demo_history.CARDS:
        assert h.statements[card]["paid"] and h.statements[card]["due"] >= h.today


def test_seeding_again_moves_today_on(db, monkeypatch):
    """The backend stays up for days; the refresh button must not reuse the
    day the process started."""
    monkeypatch.setattr(seed_demo, "TODAY", datetime.date(2026, 1, 5))
    seed_database(db)
    assert db.query(NetWorthSnapshot).order_by(NetWorthSnapshot.date.desc()).first().date == datetime.date.today()


# ─── The owner's real data stays out of it ───────────────────────────────

DEMO = {"fintrack_mode": "demo"}


def test_agent_trading_is_refused_in_demo_mode_even_with_login_off():
    client = TestClient(app, cookies=DEMO)
    for path in ("status", "positions", "proposals", "connect/status"):
        assert client.get(f"/api/agent-trading/{path}").status_code == 403, path
    assert client.post("/api/agent-trading/proposals/x/approve").status_code == 403


def test_ask_tusk_keeps_the_real_agent_and_feedback_log_out_of_the_demo(demo, monkeypatch):
    from app import database
    from app.routers import agent_trading
    from app.services import assistant_feedback, assistant_retrieval

    db, client = demo
    monkeypatch.setattr(database, "demo_engine", db.get_bind())

    def real_data(*_a, **_k):
        raise AssertionError("read the owner's real files")

    monkeypatch.setattr(agent_trading, "agent_trading_status", real_data)
    monkeypatch.setattr(assistant_feedback, "pending", real_data)
    monkeypatch.setattr(assistant_feedback, "review", real_data)
    today = datetime.date.today()
    answer = assistant_retrieval.agent_status(db, today, today, "now", "what does the agent hold?")
    assert "isn't part of the demo" in answer["answer"]
    assert client.get("/api/assistant/feedback").json() == {"pending": []}
    assert client.get("/api/assistant/feedback/review").json()["count"] == 0


def test_demo_summaries_use_the_demos_own_numbers(demo):
    db, client = demo
    client.cookies.update(DEMO)
    try:
        text = client.get("/api/analytics/narrative").json()["narrative"]
        today = datetime.date.today()
        spent = sum(t.amount for t in db.query(Transaction).filter(
            Transaction.date >= today.replace(day=1), Transaction.is_transfer.is_(False),
            # refunds come off spending, as on the Dashboard tiles beside the card
            (Transaction.amount > 0) | Transaction.is_refund.is_(True)))
        if today.day > 4:           # before that it describes last month
            assert f"${spent:,.0f}" in text
        reply = client.post("/api/chat/answer", json={"prompt_id": "net_worth_change", "horizon": "1yr"}).json()
        assert reply["source"] == "demo" and reply["answer"] is None
        assert reply["bundle"]["latest_net_worth_dollars"] == _snapshots(db)[-1].net_worth
    finally:
        client.cookies.clear()


def test_every_page_gives_the_same_payoff_dates(demo):
    """The Net Worth debt table and Ask Tusk read /analytics/debt-payoff; the
    Loans page and What If read /loans/summary. They once disagreed by years,
    because the first amortized the mortgage with escrow counted as principal."""
    db, client = demo
    payoff = client.get("/api/analytics/debt-payoff").json()
    summary = client.get("/api/loans/summary").json()
    loans = {loan["name"]: loan for loan in summary["loans"]}
    mortgage = next(d for d in payoff["debts"] if d["kind"] == "mortgage")
    assert mortgage["escrow_monthly"] > 0
    assert mortgage["monthly_payment"] + mortgage["escrow_monthly"] == pytest.approx(loans[mortgage["name"]]["monthly_payment"])
    for d in payoff["debts"]:
        if d["name"] in loans:
            assert (d["months_remaining"], d["payoff_date"]) == (loans[d["name"]]["months"], loans[d["name"]]["payoff_date"])
    assert payoff["debt_free_date"] == summary["totals"]["debt_free_date"]
    assert payoff["debt_free_date"][:7] == client.get("/api/plan/what-if").json()["baseline"]["debt_free_date"]


def test_gain_counts_only_holdings_with_a_cost(demo):
    db, client = demo
    s = client.get("/api/investments/summary").json()
    assert s["total_gain_loss"] == pytest.approx(s["gain_measured_value"] - s["total_cost_basis"], abs=0.01)
    assert s["gain_measured_value"] + s["gain_unmeasured_value"] == pytest.approx(s["total_invested"], abs=0.01)
