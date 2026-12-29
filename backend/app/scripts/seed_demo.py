"""Generate a fresh tuskledger_demo.db populated with realistic synthetic data
for the Alex Carter household persona.

Two years of transactions across multiple "connected" institutions, holdings,
mortgage detail, recurring subscriptions, budgets, categorization rules,
and a daily net-worth history. demo_history.py works the history out so that
balances, transactions, trades and net worth agree with each other.

All data is synthetic. Merchant names are real public companies (Starbucks,
Costco, Netflix, etc.) — those are public information and add realism — but
amounts, dates, accounts, and the user are entirely fabricated.

Run from the backend/ directory:
    python -m app.scripts.seed_demo

Or with a custom output path:
    python -m app.scripts.seed_demo --output /tmp/foo.db

The output file is git-ignored. The script is the source of truth — re-running
it gives a fresh database with dates relative to "today", so the demo always
looks current regardless of when the repo was cloned.

Importable functions:
  - `seed_database(db)` — wipe + re-seed using an existing session. Used by
    the in-app "Refresh demo data" button.
  - `main(output_path)` — CLI entry point: build a fresh DB file from scratch.
"""
from __future__ import annotations

import argparse
import sys
from datetime import date, timedelta
from pathlib import Path

# Allow `python app/scripts/seed_demo.py` invocation in addition to the
# preferred `python -m app.scripts.seed_demo`. The package import works
# either way.
sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from sqlalchemy import create_engine
from sqlalchemy.orm import Session, sessionmaker

from app.database import Base
from app.models import (
    Account,
    Budget,
    BudgetCategory,
    Business,
    CategoryRule,
    BusinessRule,
    SavingsGoal,
    CreditCardDetail,
    Holding,
    InvestmentTransaction,
    ManualAsset,
    MortgageDetail,
    NetWorthSnapshot,
    PlaidItem,
    Security,
    SubscriptionRule,
    Transaction,
    TransferRule,
    User,
)
from app.scripts import demo_history
from app.scripts.demo_history import LoanTerms, History, shift_month
from app.models.subscription_rule import KIND_FORCE_SUB, KIND_FORCE_NOT_SUB
from app.services.amortization import compute_pi_payment
from app.services.auth_service import generate_totp_secret, hash_password
from app.utils import utcnow


# ─── Seed configuration ──────────────────────────────────────────────
TODAY = date.today()      # moved on by set_today() each time the demo is seeded

# Mortgage: a 30-year fixed taken out almost four years ago. The servicer's
# monthly payment includes escrow (property tax + insurance), as real
# ones do, so the Loans page can split P&I from escrow. The balance is
# what this loan's own schedule leaves after MORTGAGE_PAID_MONTHS payments.
MORTGAGE_ORIGINAL = 292_500.00
MORTGAGE_RATE = 0.06125
MORTGAGE_TERM_MONTHS = 360
MORTGAGE_PAID_MONTHS = 46
MORTGAGE_ESCROW = 418.40
MORTGAGE_PI = round(compute_pi_payment(MORTGAGE_ORIGINAL, MORTGAGE_RATE, MORTGAGE_TERM_MONTHS), 2)
MORTGAGE_PAYMENT = round(MORTGAGE_PI + MORTGAGE_ESCROW, 2)

# HELOC: variable rate, paying a bit more than interest during the draw.
HELOC_BALANCE = 42318.77
HELOC_RATE = 0.0825
HELOC_PAYMENT = 450.00

# Auto loan: stored terms on the manual liability.
AUTO_BALANCE = 21436.52
AUTO_RATE = 0.0649
AUTO_PAYMENT = 489.00

# Federal student loans: several loans at different rates (how servicers
# actually hold them). Feeds the per-rate payoff view on the Loans page.
STUDENT_LOAN_PIECES = [
    {"label": "Unsub 2012", "balance": 3600.00, "rate": 0.0680, "payment": 45.00},
    {"label": "Unsub 2014", "balance": 5200.00, "rate": 0.0654, "payment": 62.00},
    {"label": "Unsub 2013", "balance": 4100.00, "rate": 0.0541, "payment": 47.00},
    {"label": "Sub 2013",   "balance": 3450.00, "rate": 0.0386, "payment": 38.00},
    {"label": "Sub 2012",   "balance": 2400.00, "rate": 0.0340, "payment": 28.00},
]
STUDENT_LOAN_PAYMENT = round(sum(p["payment"] for p in STUDENT_LOAN_PIECES), 2)

# A credit union savings account the household closed ~6 weeks ago; the
# balance moved to checking. Shows the closed-account status: history
# kept, balance no longer counted.
CLOSED_SAVINGS_CLOSED_ON = TODAY - timedelta(days=42)
CLOSED_SAVINGS_FINAL = 3180.22

HOME_VALUE = 425000.00


def set_today() -> None:
    """The backend runs for days at a time, and importing this file fixes
    TODAY. Without this, "Refresh demo data" would end at the last restart."""
    global TODAY, CLOSED_SAVINGS_CLOSED_ON
    TODAY = date.today()
    CLOSED_SAVINGS_CLOSED_ON = TODAY - timedelta(days=42)


def mortgage_balance() -> float:
    from app.services.debt_plan import _balance_after
    return round(_balance_after(MORTGAGE_ORIGINAL, MORTGAGE_RATE, MORTGAGE_PI, MORTGAGE_PAID_MONTHS), 2)


def make_history() -> History:
    """What happened over the last two years, up to today."""
    return demo_history.build_history(
        TODAY,
        loans={
            "wf_mortgage": [LoanTerms(mortgage_balance(), MORTGAGE_RATE, MORTGAGE_PI, 1)],
            "wf_heloc": [LoanTerms(HELOC_BALANCE, HELOC_RATE, HELOC_PAYMENT, 10)],
            "auto_loan": [LoanTerms(AUTO_BALANCE, AUTO_RATE, AUTO_PAYMENT, 7)],
            "student_loan": [LoanTerms(p["balance"], p["rate"], p["payment"], 22) for p in STUDENT_LOAN_PIECES],
        },
        # Mortgage, auto and student loan payments count as spending; a HELOC
        # payment is a transfer. Same rule as services/transfer_detector.
        loan_payments=[
            (1, "WF HOME MTG AUTO PAY", "Wells Fargo Mortgage", MORTGAGE_PAYMENT, False),
            (7, "HYUNDAI MOTOR FINANCE", "Hyundai Motor Finance", AUTO_PAYMENT, False),
            (10, "WF HELOC PAYMENT", "Wells Fargo HELOC", HELOC_PAYMENT, True),
            (22, "NELNET STUDENT LN", "Nelnet", STUDENT_LOAN_PAYMENT, False),
        ],
        home_value=HOME_VALUE,
        closed_savings=(CLOSED_SAVINGS_CLOSED_ON, CLOSED_SAVINGS_FINAL),
    )


# ═════════════════════════════════════════════════════════════════════
#   Top-level seeding orchestration
# ═════════════════════════════════════════════════════════════════════
def wipe_all_rows(db: Session) -> None:
    """Delete every row from every table, in FK-respecting reverse order.

    Schema is left intact — this is what we want for the in-app "Refresh
    demo data" button: same database file, same tables, just emptied and
    re-populated. Faster and safer than dropping/recreating tables.
    """
    for table in reversed(Base.metadata.sorted_tables):
        db.execute(table.delete())
    db.commit()


def seed_database(db: Session) -> dict:
    """Populate `db` with a fresh demo dataset. Wipes existing rows first.

    Returns a small summary dict the caller can log or surface to the UI.
    """
    set_today()
    wipe_all_rows(db)
    history = make_history()

    seed_user(db)
    businesses = seed_businesses(db)
    items = seed_plaid_items(db)
    accounts = seed_accounts(db, items, history)
    seed_mortgage_detail(db, accounts)
    seed_credit_card_details(db, accounts, history)
    manual_assets = seed_manual_assets(db, accounts)
    securities = seed_securities(db, history)
    holding_count = seed_holdings(db, accounts, securities, history)
    # Investment buy/sell history — feeds the Trading Tax page (FIFO
    # matcher, wash-sale calculator, harvest finder, Form 8949 export).
    # Without this seed the page renders all the chrome but every
    # section says '0 closed positions'.
    inv_txn_count = seed_investment_transactions(db, accounts, securities, history)
    seed_category_rules(db)
    seed_business_rules(db, businesses)
    # Subscription-rule overrides — manual force-tag / force-not-tag
    # examples so the Subscriptions tab demos both auto-detection and
    # the user-override layer.
    seed_subscription_rules(db)
    seed_budgets(db)
    seed_savings_goals(db, accounts)
    txn_count = seed_transactions(db, accounts, businesses, history)
    # Sprinkle a handful of free-text notes on existing transactions so
    # the new TransactionDrawer notes field has examples to show.
    seed_transaction_notes(db)
    seed_transfer_rules(db)
    seed_net_worth_snapshots(db, accounts, manual_assets, history)
    db.commit()
    seed_tax_estimate_answers(db)

    return {
        "accounts": len(accounts),
        "manual_assets": len(manual_assets),
        "transactions": txn_count,
        "holdings": holding_count,
        "investment_transactions": inv_txn_count,
        "securities": len(securities),
        "category_rules": 10,        # see seed_category_rules
        "business_rules": 5,         # see seed_business_rules
        "subscription_rules": 2,     # see seed_subscription_rules
        "savings_goals": 3,          # see seed_savings_goals
    }


def seed_tax_estimate_answers(db: Session) -> None:
    """W-2 figures for the Tax Estimate page, which a bank feed can't supply.
    Made up to sit beside the demo's paychecks. A visitor's own edits to the
    demo are left alone."""
    import json

    from app.services import plan_inputs

    if plan_inputs.load(db, "tax_estimate")[0]:
        return
    this_year = date.today().year
    years = {}
    for back in (1, 0):
        scale = 1.03 ** -back
        years[str(this_year - back)] = {
            "filing": "mfj",
            "earners": [
                {"label": "Alex", "wages": round(108000 * scale), "federal_withheld": round(11400 * scale),
                 "state_withheld": round(4300 * scale)},
                {"label": "Partner", "wages": round(61000 * scale), "federal_withheld": round(5600 * scale),
                 "state_withheld": round(2450 * scale)},
            ],
            "children": 1,
        }
    plan_inputs.save(db, "tax_estimate", json.dumps({"years": years}).encode())


def main(output_path: str) -> None:
    """CLI entry point. Builds a fresh DB file from scratch."""
    db_path = Path(output_path).resolve()
    if db_path.exists():
        db_path.unlink()
        print(f"Removed existing {db_path}")

    url = f"sqlite:///{db_path}"
    engine = create_engine(url, future=True)
    Base.metadata.create_all(engine)
    SessionLocal = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)

    db = SessionLocal()
    try:
        result = seed_database(db)
        print(f"\n✅ Seeded demo database at {db_path}")
        print(f"   {result['accounts']} accounts · {result['transactions']} transactions · "
              f"{result['holdings']} holdings · {result['manual_assets']} manual assets")
        print("   Login: demo / demo123 (auth bypassed when DEV_BYPASS_AUTH=true)")
    finally:
        db.close()


# ─── Users ────────────────────────────────────────────────────────────
def seed_user(db) -> User:
    user = User(
        username="demo",
        password_hash=hash_password("demo123"),
        totp_secret=generate_totp_secret(),
        totp_verified=True,
    )
    db.add(user)
    db.flush()
    print("User: demo / demo123")
    return user


# ─── Businesses ───────────────────────────────────────────────────────
def seed_businesses(db) -> dict:
    biz = Business(
        name="Carter Consulting LLC",
        color="#22d3ee",
        icon="briefcase",
        description="Side gig — freelance UX consulting",
        is_active=1,
    )
    db.add(biz)
    db.flush()
    return {"consulting": biz}


# ─── Plaid items ──────────────────────────────────────────────────────
def seed_plaid_items(db) -> dict:
    items = {}
    for key, item_id, inst_id, inst_name in [
        ("wf",       "demo_item_wf",       "ins_127989", "Wells Fargo"),
        ("chase",    "demo_item_chase",    "ins_56",     "Chase"),
        ("robinhood","demo_item_robinhood","ins_115617", "Robinhood"),
    ]:
        item = PlaidItem(
            item_id=item_id,
            access_token=f"demo-access-token-{key}",
            institution_id=inst_id,
            institution_name=inst_name,
            cursor=None,
        )
        db.add(item)
        items[key] = item
    db.flush()
    return items


# ─── Accounts ─────────────────────────────────────────────────────────
def seed_accounts(db, items: dict, history: History) -> dict:
    """Create the realistic mix:
      - Wells Fargo: checking, savings, mortgage
      - Chase: Sapphire credit card
      - Robinhood: brokerage
      - Manual: Apple Card, Fidelity 401(k)
    Returns dict keyed by short name.
    """
    accts = {}
    balance = {key: by_day[TODAY] for key, by_day in history.balances.items()}

    accts["wf_checking"] = Account(
        plaid_account_id="demo_acct_wf_chk",
        plaid_item_id=items["wf"].id,
        name="Everyday Checking",
        custom_name="Everyday Checking",
        type="depository",
        subtype="checking",
        institution_name="Wells Fargo",
        mask="4521",
        current_balance=balance["wf_checking"],
        available_balance=balance["wf_checking"],
        balance_as_of=TODAY,
    )

    accts["wf_savings"] = Account(
        plaid_account_id="demo_acct_wf_sav",
        plaid_item_id=items["wf"].id,
        name="Platinum Savings",
        custom_name="Emergency Savings",
        type="depository",
        subtype="savings",
        institution_name="Wells Fargo",
        mask="7733",
        current_balance=balance["wf_savings"],
        available_balance=balance["wf_savings"],
        balance_as_of=TODAY,
    )

    # Mortgage: Plaid models loans as positive balances representing what's owed.
    accts["wf_mortgage"] = Account(
        plaid_account_id="demo_acct_wf_mtg",
        plaid_item_id=items["wf"].id,
        name="Home Mortgage",
        custom_name="Mortgage",
        type="loan",
        subtype="mortgage",
        institution_name="Wells Fargo",
        mask="8270",
        current_balance=balance["wf_mortgage"],
        available_balance=None,
        balance_as_of=TODAY,
    )

    accts["chase_cc"] = Account(
        plaid_account_id="demo_acct_chase_sapphire",
        plaid_item_id=items["chase"].id,
        name="Sapphire Preferred",
        custom_name="Chase Sapphire",
        type="credit",
        subtype="credit card",
        institution_name="Chase",
        mask="9012",
        current_balance=balance["chase_cc"],
        available_balance=round(15000 - balance["chase_cc"], 2),
        balance_as_of=TODAY,
    )

    # Apple Card is manual: imported from its monthly statement.
    accts["apple_card"] = Account(
        plaid_account_id=None,
        plaid_item_id=None,  # manual
        name="Apple Card",
        custom_name="Apple Card",
        type="credit",
        subtype="credit card",
        institution_name="Goldman Sachs",
        mask="0007",
        current_balance=balance["apple_card"],
        available_balance=None,
        balance_as_of=TODAY,
    )

    accts["robinhood"] = Account(
        plaid_account_id="demo_acct_rh_brokerage",
        plaid_item_id=items["robinhood"].id,
        name="Robinhood Individual",
        custom_name="Robinhood",
        type="investment",
        subtype="brokerage",
        institution_name="Robinhood",
        mask="2244",
        current_balance=balance["robinhood"],
        available_balance=history.positions["robinhood"]["CASH"].quantity,
        balance_as_of=TODAY,
    )

    accts["fidelity_401k"] = Account(
        plaid_account_id=None,
        plaid_item_id=None,  # manual investment account
        name="Fidelity NetBenefits 401(k)",
        custom_name="401(k)",
        type="investment",
        subtype="401k",
        institution_name="Fidelity",
        mask="9988",
        current_balance=balance["fidelity_401k"],
        available_balance=None,
        balance_as_of=TODAY,
        tax_bucket="tax_deferred",
    )

    # HELOC — exercises the new HELOC-specific UI on the Loans page:
    # interest-only draw period, payment-shock callout, two-phase
    # amortization. Plaid emits this as type="loan" with a
    # subtype variant ("home equity"); the Loans page detects it via
    # isHelocSubtype() and renders the HelocPanel.
    accts["wf_heloc"] = Account(
        plaid_account_id="demo_acct_wf_heloc",
        plaid_item_id=items["wf"].id,
        name="Home Equity Line of Credit",
        custom_name="HELOC",
        type="loan",
        subtype="home equity",
        institution_name="Wells Fargo",
        mask="6612",
        current_balance=balance["wf_heloc"],
        available_balance=round(100000 - balance["wf_heloc"], 2),
        balance_as_of=TODAY,
    )

    # Closed account — history stays, balance stops counting.
    accts["cu_savings"] = Account(
        plaid_account_id="demo_acct_cu_sav",
        plaid_item_id=items["wf"].id,
        name="Share Savings",
        custom_name="Old Credit Union Savings",
        type="depository",
        subtype="savings",
        institution_name="Lakeshore Community Credit Union",
        mask="1150",
        current_balance=0.0,
        available_balance=0.0,
        balance_as_of=CLOSED_SAVINGS_CLOSED_ON,
        status="closed",
        closed_at=CLOSED_SAVINGS_CLOSED_ON,
    )

    # HSA — exercises the HSA contribution tracker tile + the 4th
    # tax bucket in the retirement simulator + the Tax Prep Pack page.
    # Without this, the HSA tracker on the dashboard shows the empty
    # state and the retirement simulator's HSA bucket is $0.
    accts["healthequity_hsa"] = Account(
        plaid_account_id=None,
        plaid_item_id=None,  # manual — HealthEquity doesn't have a clean Plaid feed
        name="HealthEquity HSA",
        custom_name="HSA",
        type="investment",
        subtype="hsa",
        institution_name="HealthEquity",
        mask="0042",
        current_balance=balance["healthequity_hsa"],
        available_balance=history.positions["healthequity_hsa"]["CASH"].quantity,
        balance_as_of=TODAY,
        tax_bucket="hsa",
    )

    # Roth IRA — gives the retirement simulator's Roth bucket a
    # non-zero starting balance so the bucket-color stack on the
    # projection chart isn't dominated entirely by tax_deferred. Also
    # demonstrates per-account tax_bucket assignment (#37).
    accts["fidelity_roth"] = Account(
        plaid_account_id=None,
        plaid_item_id=None,
        name="Fidelity Roth IRA",
        custom_name="Roth IRA",
        type="investment",
        subtype="ira",
        institution_name="Fidelity",
        mask="7711",
        current_balance=balance["fidelity_roth"],
        available_balance=None,
        balance_as_of=TODAY,
        tax_bucket="roth",
    )

    for a in accts.values():
        db.add(a)
    db.flush()
    print(f"Accounts: {len(accts)}")
    return accts


# ─── Liability detail ────────────────────────────────────────────────
def seed_mortgage_detail(db, accounts: dict) -> None:
    mtg = accounts["wf_mortgage"]
    # This year's payments so far (one on the 1st of each month).
    ytd_interest, owed = 0.0, mortgage_balance()
    for _ in range(TODAY.month):
        owed = (owed + MORTGAGE_PI) / (1 + MORTGAGE_RATE / 12)
        ytd_interest += owed * MORTGAGE_RATE / 12
    ytd_interest = round(ytd_interest, 2)
    detail = MortgageDetail(
        account_id=mtg.id,
        account_number="****8270",
        interest_rate_percentage=MORTGAGE_RATE * 100,
        interest_rate_type="fixed",
        loan_term="30y",
        loan_type_description="Conventional",
        origination_date=date(*shift_month(TODAY.year, TODAY.month, -MORTGAGE_PAID_MONTHS), 12),
        origination_principal_amount=MORTGAGE_ORIGINAL,
        maturity_date=date(*shift_month(TODAY.year, TODAY.month, MORTGAGE_TERM_MONTHS - MORTGAGE_PAID_MONTHS), 1),
        # Servicers report the total payment, escrow included.
        next_monthly_payment=MORTGAGE_PAYMENT,
        next_payment_due_date=date(*shift_month(TODAY.year, TODAY.month, 1), 1),
        last_payment_amount=MORTGAGE_PAYMENT,
        last_payment_date=date(TODAY.year, TODAY.month, 1),
        ytd_interest_paid=ytd_interest,
        ytd_principal_paid=round(MORTGAGE_PI * TODAY.month - ytd_interest, 2),
        escrow_balance=2415.00,
        has_pmi=False,
        has_prepayment_penalty=False,
        property_street="1428 Maple Hollow Lane",
        property_city="Kalamazoo",
        property_region="MI",
        property_postal_code="49006",
        property_country="US",
    )
    db.add(detail)

    # HELOC terms (Plaid reports HELOCs through the same liabilities feed).
    db.add(MortgageDetail(
        account_id=accounts["wf_heloc"].id,
        account_number="****6612",
        interest_rate_percentage=HELOC_RATE * 100,
        interest_rate_type="variable",
        loan_type_description="Home equity line of credit",
        next_monthly_payment=HELOC_PAYMENT,
        next_payment_due_date=date(*shift_month(TODAY.year, TODAY.month, 0 if TODAY.day < 10 else 1), 10),
        last_payment_amount=HELOC_PAYMENT,
        last_payment_date=date(*shift_month(TODAY.year, TODAY.month, -1 if TODAY.day < 10 else 0), 10),
        has_pmi=False,
        has_prepayment_penalty=False,
    ))


def seed_credit_card_details(db, accounts: dict, history: History) -> None:
    for key, apr in (("chase_cc", 22.99), ("apple_card", 19.24)):
        statement = history.statements[key]
        paid_on, paid = statement["paid"]
        db.add(CreditCardDetail(
            account_id=accounts[key].id,
            aprs=[{"apr_percentage": apr, "apr_type": "purchase_apr", "balance_subject_to_apr": 0.0}],
            is_overdue=False,
            last_statement_balance=statement["balance"],
            last_statement_issue_date=statement["closed"],
            last_payment_amount=paid,
            last_payment_date=paid_on,
            minimum_payment_amount=min(35.00, statement["balance"]),
            next_payment_due_date=statement["due"],
        ))


# ─── Manual assets/liabilities ───────────────────────────────────────
def seed_manual_assets(db, accounts: dict) -> dict:
    home = ManualAsset(
        name="Maple Hollow home",
        side="asset",
        type="real_estate",
        current_value=HOME_VALUE,
        value_as_of=TODAY - timedelta(days=10),
        notes="Zestimate as of last check",
        address_street="1428 Maple Hollow Lane",
        address_city="Kalamazoo",
        address_region="MI",
        address_postal_code="49006",
        address_country="US",
        plaid_mortgage_account_id=accounts["wf_mortgage"].id,
    )
    auto_loan = ManualAsset(
        name="Hyundai Tucson auto loan",
        side="liability",
        type="auto_loan",
        current_value=AUTO_BALANCE,
        value_as_of=TODAY - timedelta(days=4),
        notes="Hyundai Motor Finance · 6.49% APR",
        interest_rate=AUTO_RATE,
        monthly_payment=AUTO_PAYMENT,
    )
    # Student loan — a third loan on the Loans page so the multi-loan
    # stacked-timeline view (task #118) actually has 3+ tiers worth of
    # signal. Also exercises the GraduationCap icon and the
    # "subtype=student" override branch in iconFor().
    student_loan = ManualAsset(
        name="Nelnet student loans",
        side="liability",
        type="student_loan",
        current_value=round(sum(p["balance"] for p in STUDENT_LOAN_PIECES), 2),
        value_as_of=TODAY - timedelta(days=2),
        notes="Federal Direct loans · five loans at different rates",
        loan_tranches=[dict(p) for p in STUDENT_LOAN_PIECES],
    )
    db.add_all([home, auto_loan, student_loan])
    db.flush()
    return {"home": home, "auto_loan": auto_loan, "student_loan": student_loan}


# ─── Securities & holdings ───────────────────────────────────────────
def seed_securities(db, history: History) -> dict:
    """Create Security rows for the holdings we'll attach: real tickers at
    made-up prices (see demo_history.PRICE_PINS)."""
    secs = {}
    catalog = [
        # (ticker, name, type)
        ("FXAIX", "Fidelity 500 Index", "mutual fund"),
        ("FZROX", "Fidelity ZERO Total Market Index", "mutual fund"),
        ("VBTLX", "Vanguard Total Bond Market Index", "mutual fund"),
        ("VOO",   "Vanguard S&P 500 ETF", "etf"),
        ("AAPL",  "Apple Inc.", "equity"),
        ("MSFT",  "Microsoft Corp.", "equity"),
        ("NVDA",  "NVIDIA Corp.", "equity"),
        ("F",     "Ford Motor Co.", "equity"),
        ("CASH",  "U S Dollar", "cash"),
    ]
    for ticker, name, type_ in catalog:
        sec = Security(
            plaid_security_id=f"demo_sec_{ticker.lower()}",
            ticker_symbol="CUR:USD" if ticker == "CASH" else ticker,
            name=name,
            type=type_,
            iso_currency_code="USD",
            close_price=history.prices.on(ticker, TODAY),
            close_price_as_of=utcnow(),
            is_cash_equivalent=ticker == "CASH",
        )
        db.add(sec)
        secs[ticker] = sec
    db.flush()
    return secs


def seed_holdings(db, accounts: dict, securities: dict, history: History) -> int:
    """Where two years of buying left each account. Values add up to the
    account balances."""
    count = 0
    for key, positions in history.positions.items():
        for ticker, pos in positions.items():
            sec = securities[ticker]
            db.add(Holding(
                account_id=accounts[key].id,
                plaid_security_id=sec.plaid_security_id,
                quantity=pos.quantity,
                institution_price=sec.close_price,
                institution_price_as_of=utcnow(),
                institution_value=round(pos.quantity * sec.close_price, 2),
                cost_basis=pos.cost,
                iso_currency_code="USD",
            ))
            count += 1
    db.flush()
    return count


# ─── Business tagging rules ──────────────────────────────────────────
def seed_business_rules(db, businesses: dict) -> None:
    """Pattern-based business tagging — same shape as CategoryRule but for
    business_id. Demo seeds a handful so the Rules page has rows AND so
    new transactions matching these patterns auto-tag on sync.
    """
    biz_id = businesses["consulting"].id
    for pattern, priority in [
        ("adobe", 100),         # Adobe Creative Cloud — work tool
        ("github", 100),
        ("digitalocean", 100),
        ("stripe", 50),         # Stripe payouts — high priority, distinct merchant
        ("intuit", 100),        # QuickBooks
    ]:
        db.add(BusinessRule(pattern=pattern, business_id=biz_id, priority=priority))
    db.flush()


# ─── Savings goals ───────────────────────────────────────────────────
def seed_savings_goals(db, accounts: dict) -> None:
    """Three goals exercising different shapes: one tracking a savings
    account, one kept by hand, one drawing on two accounts."""
    db.add(SavingsGoal(
        name="Emergency Fund",
        target_amount=55000.00,
        target_date=date(TODAY.year + 1, 12, 31),
        goal_type="emergency",
        notes="Six months of expenses",
        source_account_ids=[accounts["wf_savings"].id],
        manual_current_amount=None,
        is_active=1,
    ))
    db.add(SavingsGoal(
        name="Hawaii trip",
        target_amount=6500.00,
        target_date=date(*shift_month(TODAY.year, TODAY.month, 9), 1),
        goal_type="custom",
        notes="Flights + Airbnb + activities",
        source_account_ids=[],
        manual_current_amount=2850.00,   # user-entered, not from any account
        is_active=1,
    ))
    db.add(SavingsGoal(
        name="Kitchen remodel",
        target_amount=90000.00,
        target_date=date(TODAY.year + 2, 6, 30),
        goal_type="custom",
        notes="Cabinets, counters and moving the sink wall",
        source_account_ids=[
            accounts["wf_savings"].id,
            accounts["robinhood"].id,
        ],
        manual_current_amount=None,
        is_active=1,
    ))
    db.flush()


# ─── Categorization rules ────────────────────────────────────────────
def seed_category_rules(db) -> None:
    rules = [
        ("starbucks", "Food & Dining"),
        ("costco", "Groceries"),
        ("whole foods", "Groceries"),
        ("amazon", "Shopping"),
        ("netflix", "Subscriptions"),
        ("spotify", "Subscriptions"),
        ("uber", "Transportation"),
        ("shell", "Gas & Fuel"),
        ("marathon", "Gas & Fuel"),
        ("trugreen", "Home"),
    ]
    for pattern, cat in rules:
        db.add(CategoryRule(pattern=pattern, category=cat))
    db.flush()


# ─── Budgets ─────────────────────────────────────────────────────────
def seed_budgets(db) -> None:
    """A budget for each of the last 12 months. The household set tighter
    limits this year and mostly keeps to them."""
    limits = [
        ("Loan Payments", 2920.00),
        ("Childcare", 1600.00),
        ("Groceries", 1250.00),
        ("Bills & Utilities", 660.00),
        ("Restaurants", 550.00),
        ("Shopping", 550.00),
        ("Gas & Fuel", 220.00),
        ("Subscriptions", 210.00),
        ("Home", 200.00),
        ("Gifts & Donations", 150.00),
        ("Entertainment", 100.00),
    ]
    for back in range(12):
        y, m = shift_month(TODAY.year, TODAY.month, -back)
        budget = Budget(month=m, year=y, total_limit=sum(amount for _, amount in limits))
        db.add(budget)
        db.flush()
        for category, amount in limits:
            db.add(BudgetCategory(budget_id=budget.id, category=category, limit_amount=amount))


# ─── Transactions ────────────────────────────────────────────────────
def seed_transactions(db, accounts: dict, businesses: dict, history: History) -> int:
    """Write out the transactions demo_history worked out.

    Expenses are positive and income negative, matching Plaid's
    "outflow=positive" sign.
    """
    for i, t in enumerate(history.transactions):
        db.add(Transaction(
            plaid_transaction_id=f"demo_txn_{t.date:%Y%m%d}_{i:05d}",
            account_id=accounts[t.account].id,
            name=t.name,
            merchant_name=t.merchant,
            amount=t.amount,
            date=t.date,
            category=t.category,
            is_transfer=t.transfer,
            is_refund=t.refund,
            pending=t.pending,
            business_id=businesses["consulting"].id if t.business else None,
            notes=t.notes,
        ))
    db.flush()
    return len(history.transactions)


# ─── Transfer rules ──────────────────────────────────────────────────
def seed_transfer_rules(db) -> None:
    """Per-payee transfer rule for money sent to an account the app can't
    see (the monthly Zelle to a relative)."""
    db.add(TransferRule(pattern="zelle to sam carter"))
    db.flush()


# ─── Net worth snapshots ─────────────────────────────────────────────
def seed_net_worth_snapshots(db, accounts: dict, manual_assets: dict, history: History) -> None:
    """One row a day, in the shape sync_service.take_net_worth_snapshot
    records them, so today's row matches the accounts to the cent."""
    keys = {key: (str(a.id), a.type in ("credit", "loan")) for key, a in accounts.items()}
    keys.update({key: (f"manual:{m.id}", m.side == "liability") for key, m in manual_assets.items()})
    for d in history.days:
        balances, assets, debts = {}, 0.0, 0.0
        for key, (snapshot_key, owed) in keys.items():
            value = history.balances[key][d]
            balances[snapshot_key] = value
            if owed:
                debts += value
            else:
                assets += value
        db.add(NetWorthSnapshot(
            date=d,
            total_assets=round(assets, 2),
            total_liabilities=round(debts, 2),
            net_worth=round(assets - debts, 2),
            account_balances=balances,
        ))
    db.flush()


# ─── Transaction notes ───────────────────────────────────────────────
def seed_transaction_notes(db) -> None:
    """Attach free-text notes to a handful of existing transactions so
    the new TransactionDrawer notes field has examples. Pattern-matches
    on merchant_name so it's robust to id changes between seed runs.

    Picks one per merchant (the most recent matching txn) so the demo
    isn't drowned in repetitive notes.
    """
    notes_to_attach = [
        ("Delta Air Lines", "Lake trip with the Hendersons, they owe us for one seat"),
        ("Comcast Internet", "Plan upgraded to gigabit"),
        ("Best Buy",     "Gift for Sarah"),
        ("TruGreen",     "Last visit of the season"),
        ("Hyundai Service", "60k service, next one in the spring"),
    ]
    for merchant, note in notes_to_attach:
        txn = (
            db.query(Transaction)
            .filter(Transaction.merchant_name == merchant)
            .order_by(Transaction.date.desc())
            .first()
        )
        if txn is not None:
            txn.notes = note
    db.flush()


# ─── Investment transactions (Trading Tax page) ──────────────────────
def seed_investment_transactions(db, accounts: dict, securities: dict, history: History) -> int:
    """The Robinhood account's trades, for the Trading Tax page. See
    demo_history._brokerage for what each one is there to show. The 401(k),
    HSA and Roth only accumulate, so they have none.
    """
    for i, t in enumerate(history.trades):
        sec = securities[t.ticker]
        if t.kind in ("buy", "sell"):
            # amount: positive = cash OUT (buy), negative = cash IN (sell),
            # Plaid's convention.
            sign = 1 if t.kind == "buy" else -1
            row = dict(type=t.kind, subtype=t.kind, quantity=sign * t.quantity, price=t.price,
                       amount=round(sign * t.quantity * t.price, 2))
        else:
            row = dict(type="cash", subtype=t.kind, quantity=0, price=0, amount=t.price)
        db.add(InvestmentTransaction(
            plaid_investment_transaction_id=f"demo_inv_{i:04d}_{t.kind}_{t.ticker.lower()}",
            account_id=accounts[t.account].id,
            plaid_security_id=sec.plaid_security_id,
            date=t.date,
            name=t.name,
            fees=0.0,
            iso_currency_code="USD",
            **row,
        ))
    db.flush()
    print(f"Investment transactions: {len(history.trades)}")
    return len(history.trades)


# ─── Subscription rule overrides ─────────────────────────────────────
def seed_subscription_rules(db) -> None:
    """Manual force-tag / force-not-tag examples so the Subscriptions
    tab demos the override layer alongside the auto-detector.

    Without these, every demoed subscription is auto-detected, which
    leaves the SubscriptionRule feature invisible — it looks like the
    app has no manual control. Two seeded rows:

      1. force_subscription on a brand-new SaaS (Linear) that's only
         been charged once — too new for the auto-detector to flag,
         but the user knows it's an annual sub.
      2. force_not_subscription on Apple (the user's Apple Card hits
         a similar amount monthly by coincidence — appears recurring
         but isn't actually a subscription cycle).
    """
    db.add(SubscriptionRule(
        pattern="linear",
        kind=KIND_FORCE_SUB,
        priority=100,
        notes="Annual sub, only charged once so far — demo of the manual force-tag feature.",
    ))
    db.add(SubscriptionRule(
        pattern="apple.com/bill",
        kind=KIND_FORCE_NOT_SUB,
        priority=100,
        notes="Apple iCloud + App Store charges hit the same amount most months by coincidence; "
              "not a real subscription cycle. Force-untagged to keep the Subscriptions list clean.",
    ))
    db.flush()


# ═════════════════════════════════════════════════════════════════════
if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--output", "-o",
        default="./tuskledger_demo.db",
        help="Path for the demo SQLite database (default: ./tuskledger_demo.db)",
    )
    args = parser.parse_args()
    main(args.output)
