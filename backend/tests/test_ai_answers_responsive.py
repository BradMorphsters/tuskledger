"""Is the answer an answer to the question that was asked?

The routing corpus (test_ask_common_questions) pins which retriever a phrasing reaches. This file
pins the other half, which an audit found untested: that Ask Tusk never answers about the thing it
was told to leave out, never says "Yes" about a different bill, never quietly drops half of a
question or a time range, agrees with the Dashboard on refunds — and that AI-written text only
reaches the screen (or the speaker) when every figure in it was computed by Python.

All data is the fictional household from test_ask_common_questions. No model runs here: where the
model's reply matters, a stub stands in for it.
"""
from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

from app.config import settings
from app.database import get_db, get_real_db
from app.main import app
from app.services import assistant, assistant_retrieval as ret, grounding, llm_ollama
from tests.test_ask_common_questions import TODAY, ask, household  # noqa: F401  (fixture)


# ── "leave this out" must never answer about the thing left out ──────────
@pytest.mark.parametrize("q, left_out, rest, everything", [
    ("how much did I spend besides groceries this month", "$170", "$2,970.97", "$3,140.97"),
    ("what did I spend apart from dining this month", "$54", "$3,086.97", "$3,140.97"),
    ("spending excluding shopping this month", "$784.98", "$2,355.99", "$3,140.97"),
    ("how much did I spend this month excluding the mortgage", "$1,800", "$1,340.97", "$3,140.97"),
    ("how much did I spend this month not counting Mega Mart", "$65", "$3,075.97", "$3,140.97"),
])
def test_exclusion_subtracts_instead_of_answering_about_it(household, q, left_out, rest, everything):
    r = ask(household, q)
    assert r["intent"] == "spending_excluding" and r["found"]
    assert r["answer"].startswith("Leaving out")
    for figure in (left_out, rest, everything):
        assert figure in r["answer"]


@pytest.mark.parametrize("q", [
    "how much did I spend other than gas",
    "how much did I spend not counting groceries",
])
def test_exclusion_is_understood_without_a_time_phrase(household, q):
    assert ask(household, q)["intent"] == "spending_excluding"


@pytest.mark.parametrize("q", [
    "how much did I spend this month besides the zoo",          # names nothing in the ledger
    "what's my net worth excluding the house",                  # not a spending total
    "what's my biggest purchase other than the mortgage",
    "which accounts do I have besides checking",
])
def test_exclusions_it_cannot_do_are_refused_not_inverted(household, q):
    r = ask(household, q)
    assert r["found"] is False
    assert r["intent"] in ("spending_excluding", "unsupported_exclusion")
    assert "$" not in r["answer"].split("try")[0]               # no figure about the wrong thing


def test_non_recurring_still_goes_to_the_one_off_ranking(household):
    assert ask(household, "largest non recurring charge last month")["intent"] == "largest_transactions"


# ── "did I pay X" says Yes only about X ──────────────────────────────────
def test_named_payee_gets_a_yes_about_that_payee(household):
    r = ask(household, "did I pay the City Power bill")
    assert r["answer"].startswith("Yes") and "City Power" in r["answer"] and "$140" in r["answer"]
    assert "Yes" in ask(household, "did I pay the mortgage")["answer"]


@pytest.mark.parametrize("q", ["did I pay the electric bill", "did I pay my internet bill", "did I pay the water bill"])
def test_unnamed_bill_never_gets_a_yes_about_another_payment(household, q):
    a = ask(household, q)["answer"]
    assert not a.startswith("Yes")
    assert "Home Lender" not in a and "$1,800" not in a


def test_bill_named_by_kind_lists_what_was_paid_in_that_category(household):
    r = ask(household, "did I pay the electric bill")
    assert "can't tell which payee" in r["answer"] and "City Power" in r["answer"] and "Fiber Net" in r["answer"]


# ── two things asked about → both answered ───────────────────────────────
def test_two_merchants_are_both_counted(household):
    r = ask(household, "how much did I spend at Grocer Mart and Mega Mart")
    assert "Grocer Mart" in r["answer"] and "Mega Mart" in r["answer"] and "$515" in r["answer"]


def test_two_categories_are_both_counted(household):
    r = ask(household, "how much did I spend on groceries and dining")
    assert "Groceries" in r["answer"] and "Dining" in r["answer"] and "$448" in r["answer"]


# ── the question's own subject and time range ────────────────────────────
def test_has_spending_gone_up_compares_instead_of_listing_oddities(household):
    r = ask(household, "has my spending gone up")
    assert r["intent"] == "spending_compare" and "than by day 15 of last month" in r["answer"]


@pytest.mark.parametrize("q, window", [
    ("how much did I spend a week ago", "in the week ending Sep 8"),
    ("what did I spend 2 weeks ago", "in the week ending Sep 1"),
    ("how much did I spend in the last two weeks", "the last 2 weeks"),
    ("how much did I spend in the last 6 months", "the last 6 months"),
    ("how much did I spend 3 days ago", "on Sep 12"),
    ("what did I spend two months ago", "in July"),
])
def test_time_ranges_are_not_collapsed_to_the_default(household, q, window):
    r = ask(household, q)
    assert r["intent"] == "spending_total" and r["window"] == window
    assert "in in " not in r["answer"] and "in on " not in r["answer"]


def test_six_months_is_more_than_one(household):
    six = ask(household, "how much did I spend in the last 6 months")["rows"][0]["total"]
    one = ask(household, "how much did I spend in the last 30 days")["rows"][0]["total"]
    assert six > 4 * one


# ── refunds come off spending, as on the Dashboard ───────────────────────
def test_spending_totals_net_refunds_and_say_so(household):
    month = ask(household, "how much did I spend this month")
    assert "$3,140.97" in month["answer"] and "after $45 in refunds" in month["answer"]
    assert "$784.98" in ask(household, "how much did I spend on shopping this month")["answer"]
    store = ask(household, "how much did I spend at Mega Mart this month")
    assert "$65" in store["answer"] and "after $45 in refunds" in store["answer"]


def test_no_refund_note_when_there_were_none(household):
    assert "refund" not in ask(household, "what did I spend last month")["answer"]


def test_ai_summary_bundles_net_refunds_too(household):
    import datetime as dt
    from app.services import chat_prompts, weekly_digest as wd
    b = chat_prompts.build_bundle(household, "spending_total", "1mo", today=TODAY)
    start = TODAY - dt.timedelta(days=29)
    dashboard_rule = wd._spend_and_income(wd._week_txns(household, start, TODAY))[0]
    assert b["total_spent_dollars"] == dashboard_rule
    gross = sum(t.amount for t in wd._week_txns(household, start, TODAY) if t.amount > 0)
    assert round(gross - b["total_spent_dollars"], 2) == 45.0


# ── the three planning pages ─────────────────────────────────────────────
@pytest.mark.parametrize("q, intent", [
    ("what's my tax estimate", "tax_estimate"),
    ("how much tax will I owe", "tax_estimate"),
    ("am I getting a tax refund this year", "tax_estimate"),
    ("what's my tax bracket", "tax_estimate"),
    ("how much did I pay in property taxes", "spending_total"),     # a spending question, not the estimate
    ("what if I pay an extra 200 a month on the mortgage", "what_if"),
    ("what happens if I spend $300 less a month", "what_if"),
    ("how was last month", "monthly_review"),
    ("monthly review", "monthly_review"),
    ("anything to review for August", "monthly_review"),
    ("how am I doing", "briefing"),                                 # unchanged
    ("how much are capital gains this year", "trading_tax"),        # unchanged
])
def test_planning_pages_are_routed(q, intent):
    assert ret.route(q) == intent


def test_tax_estimate_asks_for_wages_rather_than_guessing(household):
    r = ask(household, "how much tax will I owe")
    assert r["found"] is False and "wages" in r["answer"] and "$" not in r["answer"]


def test_tax_estimate_reads_the_saved_page(household):
    from app.services import plan_inputs
    year = ret._now().year
    plan_inputs.save(household, "tax_estimate", {"years": {str(TODAY.year): {
        "filing": "mfj", "earners": [{"label": "Acme", "wages": 120000, "federal_withheld": 9000, "state_withheld": 3000}]}}})
    r = ask(household, f"how much tax will I owe for {TODAY.year}")
    assert r["found"] and str(TODAY.year) in r["answer"]
    assert ("owe about" in r["answer"]) or ("get back about" in r["answer"])
    assert "not a filed return" in r["answer"]
    ok, why = grounding.check(r["answer"], r["facts"] + [year])
    assert ok, why


def test_what_if_runs_the_named_change(household):
    r = ask(household, "what if I pay an extra 200 a month on the mortgage")
    assert r["found"] and "an extra $200 a month toward your loans" in r["answer"]
    assert "sooner" in r["answer"] and "less in interest" in r["answer"]
    lower = ask(household, "what if I spend $300 more a month")
    assert "spending $300 more a month" in lower["answer"] and "lower" in lower["answer"]


def test_monthly_review_summarises_the_month_just_ended(household):
    r = ask(household, "how was last month")
    assert r["window"] == "August" and "$5,200 in" in r["answer"] and "$3,195.99 out" in r["answer"]
    assert "Monthly Review has the list" in r["answer"]


# ── the number check on AI-written text ──────────────────────────────────
@pytest.mark.parametrize("text, allowed", [
    ("net worth is up $12,400", [-12400]),                       # a loss told as a gain
    ("$87 at the cafe and $42 on parking", [3142]),              # small figures used to pass unchecked
    ("your savings rate is 63%", [3142]),                        # so did any percentage
    ("about $1,240,000", [1234567]),                             # so did anything within 1%
    ("you owe $1,999 on that card", [5]),                        # and anything that looked like a year
    ("spending hit $47K", [47.0]),                               # and K/M suffixes
    ("Net worth is down $500 today", [500]),
])
def test_grounding_rejects_what_the_old_check_let_through(text, allowed):
    assert grounding.check(text, allowed)[0] is False


@pytest.mark.parametrize("text, allowed", [
    ("about $512,346", [512345.51]),
    ("spending hit $47K", [46980.0]),
    ("You've spent $3,190 over the past 30 days and saved 23%", [3190.2, 0.23]),
    ("Net worth is down $500 today", [-500]),
    ("Spending fell to $3,190", [3190]),
    ("Your 401k holds $62,000 as of Sep 15, 2026", [62000]),
])
def test_grounding_accepts_faithful_writing(text, allowed):
    assert grounding.check(text, allowed) == (True, None)


SOURCE = "Net worth is about $73,250, up $500 today. You've spent about $3,190 over the past 30 days."


@pytest.mark.parametrize("rephrase, ok", [
    ("Morning! Net worth is about $73,250, up $500 today, and you've spent about $3,190 over the past 30 days.", True),
    ("Net worth is about $73,250, down $500 today. You've spent about $3,190 over the past 30 days.", False),
    ("Net worth is about $73,250, up $500 today.", False),                                    # dropped a figure
    ("Net worth is about $73,250, up $500 today. You've spent about $3,190, roughly $106 a day.", False),
    ("Net worth is not $73,250; it's up $500 and you've spent $3,190.", False),               # yes → no
])
def test_a_rephrase_must_be_faithful(rephrase, ok):
    assert grounding.check(rephrase, [], source=SOURCE)[0] is ok


class _Model:
    """Stands in for the local model: says whatever the test tells it to."""
    def __init__(self, reply):
        self.reply = reply

    def complete(self, system, user):
        if isinstance(self.reply, Exception):
            raise self.reply
        return self.reply


def _use_model(monkeypatch, reply):
    monkeypatch.setattr(settings, "LLM_ENABLED", True)
    monkeypatch.setattr(llm_ollama, "ready_client", lambda: None if reply is None else _Model(reply))


def test_spoken_briefing_keeps_a_faithful_rephrase_and_drops_an_unfaithful_one(household, monkeypatch):
    base = assistant._briefing_text(assistant.gather_snapshot(household))
    assert "$" in base
    _use_model(monkeypatch, "Good morning! " + base)
    assert assistant.briefing(household)["source"] == "ollama"
    _use_model(monkeypatch, base.replace("up", "down") + " That's $9,999 more than last week.")
    out = assistant.briefing(household)
    assert out["source"] == "template" and out["briefing"] == base
    _use_model(monkeypatch, None)                                 # Ollama not running
    assert assistant.briefing(household)["briefing"] == base


def test_briefing_does_not_state_a_change_over_a_truncated_history():
    snap = {"net_worth_change": {"latest_net_worth_dollars": 50000, "change_dollars": 4000,
                                 "horizon_label": "over the past year", "baseline_truncated": True}}
    text = assistant._briefing_text(snap)
    assert "$50,000" in text and "4,000" not in text


def test_briefing_calls_no_change_unchanged():
    snap = {"net_worth_change": {"latest_net_worth_dollars": 50000, "change_dollars": 0.0, "horizon_label": "today"}}
    assert assistant._briefing_text(snap) == "Net worth is about $50,000, unchanged today."


def test_a_rephrase_may_leave_out_a_zero():
    assert grounding.check("You owe nothing more; $120 is due.", [], source="$120 is due and $0 is overdue, nothing more.")[0]


def test_fallback_answer_reads_the_snapshot(household):
    text = assistant._template("anything", assistant.gather_snapshot(household))
    assert "Net worth is about $" in text


def test_rephrase_is_dropped_when_it_changes_the_answer(monkeypatch):
    det = "Yes — $1,800 to Home Lender on Sep 1."
    _use_model(monkeypatch, "Yep, $1,800 went to Home Lender on Sep 1.")
    assert ret._maybe_rephrase("q", det, [1800.0]).startswith("Yep")
    _use_model(monkeypatch, "No, you haven't paid $1,800 to Home Lender on Sep 1.")
    assert ret._maybe_rephrase("q", det, [1800.0]) == det
    _use_model(monkeypatch, "Yes, $1,850 to Home Lender on Sep 1.")
    assert ret._maybe_rephrase("q", det, [1800.0]) == det


@pytest.fixture()
def client(household):
    app.dependency_overrides[get_db] = lambda: household
    app.dependency_overrides[get_real_db] = lambda: household
    saved = settings.DEV_BYPASS_AUTH
    settings.DEV_BYPASS_AUTH = True
    try:
        yield TestClient(app)
    finally:
        app.dependency_overrides.clear()
        settings.DEV_BYPASS_AUTH = saved


ASK = {"prompt_id": "spending_total", "horizon": "1yr"}


def test_ask_panel_falls_back_when_the_model_is_not_running(client, monkeypatch):
    _use_model(monkeypatch, None)
    r = client.post("/api/chat/answer", json=ASK)
    assert r.status_code == 200
    body = r.json()
    assert body["source"] == "fallback" and body["answer"] is None and body["bundle"]["total_spent_dollars"] > 0


def test_ask_panel_withholds_an_answer_with_an_invented_figure(client, monkeypatch):
    _use_model(monkeypatch, "You spent $9,876 over the past 12 months.")
    body = client.post("/api/chat/answer", json=ASK).json()
    assert body["source"] == "fallback" and body["reason"] == "unverified" and body["answer"] is None
    streamed = client.post("/api/chat/answer?stream=true", json=ASK).text
    assert "9,876" not in streamed and '"fallback"' in streamed


def test_ask_panel_shows_a_grounded_answer(client, monkeypatch):
    total = client.post("/api/chat/answer", json=ASK).json()["bundle"]["total_spent_dollars"]
    _use_model(monkeypatch, f"You spent ${total:,.2f} over the past 12 months.")
    body = client.post("/api/chat/answer", json=ASK).json()
    assert body["source"] == "ollama" and f"${total:,.2f}" in body["answer"]
    assert f"{total:,.2f}"[:5] in client.post("/api/chat/answer?stream=true", json=ASK).text


def test_dashboard_summary_falls_back_instead_of_failing(client, monkeypatch):
    from app.routers import analytics
    analytics._NARRATIVE_CACHE.clear()
    _use_model(monkeypatch, None)
    body = client.get("/api/analytics/narrative").json()
    assert body["source"] == "fallback" and body["narrative"]
    _use_model(monkeypatch, "You spent $123,456 this month, which is 99% above normal.")
    body = client.get("/api/analytics/narrative?refresh=true").json()
    assert body["source"] == "fallback" and "123,456" not in body["narrative"]
    assert analytics._NARRATIVE_CACHE == {}                        # an unverified text is never cached
