"""Realized capital-gain / wash-sale calculator.

Pure functions — no DB or HTTP dependencies. Given a chronologically
ordered list of investment transactions (buys + sells), produce:

  - per-sell `match` records: which buy lot(s) covered the sale, the
    holding period of each match, the gain or loss, and whether the
    loss was disallowed under IRC §1091 (wash sale rule)
  - aggregate YTD summary: realized ST gain / loss, realized LT gain /
    loss, disallowed wash-sale loss, estimated tax owed at the user's
    marginal bracket
  - per-open-position metadata: cost basis, days-until-long-term, the
    tax delta if held to LT vs sold today

Conventions match Plaid's investment_transactions schema:
  - quantity is POSITIVE for buys, NEGATIVE for sells
  - price is per-share
  - amount is the cash impact (positive = cash leaving the account on
    a buy, negative = cash entering on a sell)
  - We treat fees as added-to-basis on buys and subtracted-from-proceeds
    on sells (the standard cost-basis convention)

Algorithm:
  - Group transactions by symbol (Plaid security id)
  - For each symbol, walk transactions in chronological order:
      buy → push a Lot onto an open-lots queue (FIFO by default)
      sell → pop lots from the queue until the sell qty is satisfied,
              recording one match per consumed lot
  - After all matches are recorded, run a wash-sale pass:
      for each loss match, scan the symbol's transactions for any BUY
      of that symbol within 30 days BEFORE the sell date or 30 days
      AFTER. If found, mark the disallowed loss and roll the disallowed
      amount into the basis of the qualifying replacement buy lot.

What we model:
  - FIFO matching (the default for nearly every brokerage including
    Robinhood; specific-identification can be added later).
  - 31-day window on either side of the sell (IRS §1091 is "30 days
    before or after," interpreted inclusively → 31 days each side).
  - Holding period = sell_date - buy_date. > 365 days = LT, else ST.
  - Wash sale disallowed loss is added to the basis of the replacement
    buy lot, NOT permanently lost (it just defers the deduction).

What we do NOT model (yet):
  - Substantially identical securities beyond exact symbol match
    (options on the same underlying, different ETFs tracking the same
    index, etc. — much more complex, requires a substantial-similarity
    table; safe-conservative is "exact symbol only").
  - The permanent disallowance when the replacement buy is in an IRA
    (Rev. Rul. 2008-5). The loss is disallowed here too, but shown as
    deferred into the replacement lot's basis.
  - Dividend reinvestment as wash-sale-triggering buys (it does count
    under IRS rules but DRIP txns from Plaid are usually flagged
    type='dividend' subtype='dividend' — the caller can include them
    if they want them treated as wash-triggering buys).
"""
from __future__ import annotations

import datetime
from collections import defaultdict, deque
from dataclasses import dataclass, field
from typing import Optional


# Holding-period boundary. IRS rule: > 1 year for LT treatment.
# We use strictly > 365 days (i.e., day 366+) to be conservative —
# leap years and the "one year and one day" common-law reading both
# work out to the same answer for the cases that matter.
LT_DAYS = 366

# Wash sale window — 30 days BEFORE or AFTER the loss sale.
# IRS uses "during the 61-day period beginning 30 days before the
# date of the sale and ending 30 days after." We use ±30 inclusive
# = a 61-day window total.
WASH_WINDOW_DAYS = 30

# Whose sales are taxed. 'excluded' only means "leave out of the retirement
# projection" (e.g. borrowed money), so sales there are still taxable.
TAXABLE_BUCKETS = ("taxable", "excluded")

# Plaid subtypes that say outright that sales inside the account aren't
# taxed. Consulted only while the account has no tax_bucket. Names are not
# guessed from, and anything ambiguous (trust, annuity, stock plan, other)
# stays taxable: showing tax that isn't due is the safer mistake.
TAX_ADVANTAGED_SUBTYPES = frozenset({
    "401a", "401k", "403b", "457", "457b", "529", "education savings account",
    "health reimbursement arrangement", "hsa", "ira", "keogh",
    "non-taxable brokerage account", "pension", "profit sharing plan",
    "retirement", "roth", "roth 401k", "roth ira", "sarsep", "sep ira",
    "simple ira", "thrift savings plan",
})


# The retirement projection's bucket for subtypes that also say WHICH kind of
# account it is. Left out, so they stay taxable there: "retirement" and
# "pension" (which kind?), and 529s and the like (not retirement money).
_BUCKET_BY_SUBTYPE = {
    **dict.fromkeys((
        "401a", "401k", "403b", "457", "457b", "ira", "keogh", "profit sharing plan",
        "sarsep", "sep ira", "simple ira", "thrift savings plan",
    ), "tax_deferred"),
    **dict.fromkeys(("roth", "roth 401k", "roth ira"), "roth"),
    "hsa": "hsa",
}


def retirement_bucket(tax_bucket: Optional[str], subtype: Optional[str] = None) -> str:
    """The account's bucket in the retirement projection: the owner's own
    choice, else what the subtype states outright, else "taxable"."""
    return tax_bucket or _BUCKET_BY_SUBTYPE.get((subtype or "").strip().lower(), "taxable")


def is_tax_advantaged(tax_bucket: Optional[str], subtype: Optional[str] = None) -> bool:
    """Do sales in this account go untaxed (401(k), IRA, HSA, ...)?

    The one test behind realised gains, Form 8949, harvesting and the wash
    watch. The owner's own tax_bucket always wins over the subtype.
    """
    if tax_bucket:
        return tax_bucket not in TAXABLE_BUCKETS
    return (subtype or "").strip().lower() in TAX_ADVANTAGED_SUBTYPES


@dataclass
class Lot:
    """An open buy lot — depleted by sells in FIFO order. The
    `disallowed_basis_added` field accumulates wash-sale adjustments
    that the IRS rolls forward into the replacement lot's basis.
    `account_id` tracks which account the lot lives in — brokerages
    report 1099-Bs per account with per-account FIFO, so we mirror
    that here for reconciliation."""
    buy_date: datetime.date
    quantity: float
    cost_per_share: float            # includes pro-rata fees
    plaid_txn_id: Optional[str] = None
    account_id: Optional[int] = None
    disallowed_basis_added: float = 0.0  # wash-sale adjustments
    # Shares of this lot already used as wash-sale replacements. Each
    # replacement share can absorb the disallowed loss of only one sold
    # share (Treas. Reg. §1.1091-1(c)); without this a single small buy
    # could wash any number of losses.
    replacement_shares_used: float = 0.0
    # The `Match.wash_sale_replacements` records this lot absorbed, so their
    # "locked" amounts can shrink as the lot is sold.
    wash_parts: list = field(default_factory=list)


def _lot_replacement_capacity(lot: "Lot") -> float:
    """Shares of `lot` still available to serve as a wash replacement."""
    return max(0.0, lot.quantity - lot.replacement_shares_used)


def _apply_wash(match: "Match", lot: "Lot", lot_txn_id: Optional[str], lot_account_id) -> float:
    """Disallow the loss on as many of `match`'s shares as `lot` can still
    replace, roll that amount into the lot's basis, and record it.

    IRC §1091 / Treas. Reg. §1.1091-1(c): when fewer shares are re-acquired
    than were sold at a loss, only the loss on the re-acquired number of
    shares is disallowed, and each replacement share is matched once.
    Returns the number of shares washed (0 when nothing applied).
    """
    remaining = match.quantity - match.wash_sale_washed_quantity
    take = min(remaining, _lot_replacement_capacity(lot))
    if take <= 1e-9 or match.gain_loss >= 0:
        return 0.0
    disallowed = round(-match.gain_loss * take / match.quantity, 2)
    match.wash_sale_washed_quantity += take
    match.wash_sale_disallowed = round(match.wash_sale_disallowed + disallowed, 2)
    part = {
        "txn_id": lot_txn_id,
        "account_id": lot_account_id,
        "quantity": round(take, 6),
        "disallowed": disallowed,
        "locked": disallowed,
    }
    match.wash_sale_replacements.append(part)
    lot.wash_parts.append(part)
    if match.wash_sale_replacement_txn_id is None:
        match.wash_sale_replacement_txn_id = lot_txn_id
    if match.account_id != lot_account_id and match.wash_sale_replacement_account_id is None:
        match.wash_sale_replacement_account_id = lot_account_id
    lot.replacement_shares_used += take
    lot.disallowed_basis_added += disallowed
    return take


def _drain_wash(lot: "Lot", taken: float, tax_advantaged_account_ids: frozenset) -> None:
    """After `taken` shares left `lot`, release their share of the wash-sale
    amounts it carries, so the per-share adjustment stays constant.

    A loss washed by a purchase in an IRA, 401(k) or HSA stays locked: selling
    those shares isn't taxed, so the loss never comes back (Rev. Rul. 2008-5).
    """
    kept = lot.quantity / (taken + lot.quantity) if lot.quantity > 1e-9 else 0.0
    lot.disallowed_basis_added *= kept
    if lot.account_id not in tax_advantaged_account_ids:
        for part in lot.wash_parts:
            part["locked"] *= kept


@dataclass
class Match:
    """One sell-to-buy match. A single sell can produce multiple
    matches when it spans multiple lots."""
    symbol: str
    sell_date: datetime.date
    buy_date: datetime.date
    quantity: float
    proceeds: float                  # per-share net of pro-rata sell fees, × qty
    basis: float                     # per-share cost (including disallowed adjustments) × qty
    gain_loss: float                 # proceeds - basis
    holding_period_days: int
    term: str                        # 'ST' or 'LT'
    wash_sale_disallowed: float = 0.0  # 0.0 if not a wash sale; > 0 = disallowed loss amount
    sell_txn_id: Optional[str] = None
    buy_txn_id: Optional[str] = None
    # Account this match belongs to. Lets the UI scope a per-account
    # display while the underlying calculation still considers the full
    # taxpayer-wide picture for wash-sale purposes.
    account_id: Optional[int] = None
    # When the wash-sale replacement buy is in a DIFFERENT account
    # (the cross-account case — e.g. selling in a brokerage and buying
    # in an IRA), surface that for the UI to flag specially. If both
    # are in the same account, this is None.
    wash_sale_replacement_account_id: Optional[int] = None
    # Plaid txn id of the replacement BUY that absorbed this loss's
    # disallowance. Lets the summary distinguish "disallowed but the
    # replacement lot is still open" (loss truly stuck this year) vs
    # "disallowed but the replacement lot was sold downstream" (loss
    # captured via inflated basis). Without this, the headline tile
    # double-counts each chain link.
    wash_sale_replacement_txn_id: Optional[str] = None
    # Shares of this loss that were re-acquired inside the wash window.
    # Only the loss on these shares is disallowed (§1.1091-1(c)); the
    # rest of the loss stays deductible. Equals `quantity` for a full wash.
    wash_sale_washed_quantity: float = 0.0
    # Every replacement buy that absorbed part of this loss:
    # {"txn_id", "account_id", "quantity", "disallowed", "locked"}. A loss can be
    # washed by several buys; `wash_sale_replacement_txn_id` keeps the
    # first one for display.
    wash_sale_replacements: list = field(default_factory=list)
    # The part of `wash_sale_disallowed` whose replacement shares are still
    # held. The rest went into the cost of replacement shares since sold.
    wash_sale_locked: float = 0.0


@dataclass
class OpenPosition:
    """An open lot still held at the as-of date — surface to the UI as
    'X days until long-term' + tax-savings-if-held. One entry per
    (account, security) pair so the user sees AAPL-in-Robinhood and
    AAPL-in-IRA as separate rows, matching the brokerage 1099-B view."""
    symbol: str
    plaid_security_id: str           # stable identifier; symbol is display-only
    account_id: Optional[int]        # None only for legacy callers without account context
    quantity: float
    cost_basis: float                # total $, all lots in this (account, security) group
    avg_cost_per_share: float
    earliest_buy_date: datetime.date  # used to compute LT countdown
    days_held_so_far: int
    days_until_lt: int               # 0 if already LT
    is_long_term: bool


WASH_SCOPE_ALL_ACCOUNTS = "all_accounts"        # IRS rule (default) — taxpayer-wide
WASH_SCOPE_PER_ACCOUNT = "per_account"          # Broker-style — per-account only
WASH_SCOPE_SELECTED = "selected_accounts"       # Bounded — only the user's selected set


def compute_realized_pnl(
    transactions: list[dict],
    as_of: Optional[datetime.date] = None,
    wash_sale_scope: str = WASH_SCOPE_ALL_ACCOUNTS,
    wash_sale_account_ids: Optional[set] = None,
    tax_advantaged_account_ids: frozenset = frozenset(),
) -> dict:
    """Walk transactions, produce match records + open lots + summary.

    `tax_advantaged_account_ids`: accounts whose losses were never deductible,
    so they can't be washed (that would move an IRA's loss into the basis of a
    taxable lot). Their BUYS still wash a loss taken in a taxable account.

    Each transaction dict expects:
      - 'date' (datetime.date)
      - 'plaid_security_id' (str) — symbol grouping key
      - 'symbol' (str, optional) — for display only; falls back to security_id
      - 'type' (str) — 'buy' or 'sell' (others ignored)
      - 'quantity' (float, positive)
      - 'price' (float, per-share, positive)
      - 'fees' (float, optional, default 0)
      - 'plaid_investment_transaction_id' (str, optional) — for traceability

    Returns:
      {
        'matches': [Match, ...],            # one per buy-lot consumed
        'open_positions': [OpenPosition, ...],
        'summary': {
            'st_gain': float,    # > 0 = net gain, < 0 = net loss
            'st_loss': float,
            'lt_gain': float,
            'lt_loss': float,
            'wash_sale_disallowed': float,  # total disallowed
            'net_realized': float,          # st + lt, after wash-sale adjustments
            ...
        }
      }
    """
    if as_of is None:
        as_of = datetime.date.today()

    # ── Group by (account_id, security_id) for FIFO matching ──
    # Brokerages report 1099-Bs PER ACCOUNT with their own per-account
    # FIFO lot tracking, so our matches must mirror that structure for
    # the user's tax-time reconciliation to line up.
    #
    # Wash-sale scoping (further down) is configurable:
    #   WASH_SCOPE_ALL_ACCOUNTS (default): scan ALL accounts' buys
    #     for the same security. Matches IRC §1091 + Rev. Rul. 2008-5
    #     — the rule applies per taxpayer.
    #   WASH_SCOPE_PER_ACCOUNT: only scan buys in the SAME account as
    #     the loss. Matches what brokerages enforce on 1099-Bs (each
    #     broker only sees their own accounts). Less conservative than
    #     the IRS rule; useful when retirement accounts can't possibly
    #     hold the same individual securities being traded.
    by_account_symbol: dict[tuple, list[dict]] = defaultdict(list)
    # NOTE: earlier revisions also built buys_by_security /
    # buys_by_account_security indexes here for wash-sale scanning, but the
    # interleaved chronological pass below does wash detection inline off
    # `open_lots_by_group` and `matches`, so those indexes were never read.
    # Removed as dead code (they doubled the pre-pass allocation for large
    # histories with no consumer).
    for t in transactions:
        sec_id = t.get("plaid_security_id")
        if not sec_id:
            continue  # cash-only / unmapped transactions skipped
        ttype = (t.get("type") or "").lower()
        if ttype not in ("buy", "sell"):
            continue
        by_account_symbol[(t.get("account_id"), sec_id)].append(t)
    for k in by_account_symbol:
        by_account_symbol[k].sort(key=lambda t: (t["date"], t.get("plaid_investment_transaction_id") or ""))

    # ── Chronological interleaved pass ──
    # Process all (buy, sell) txns in date order, doing wash detection
    # inline. This is the difference between this v2 and the older
    # pass-1-FIFO-then-pass-2-wash design: when a buy at T+5 triggers
    # wash on a loss-sell at T, the disallowed amount lands on the new
    # lot's `disallowed_basis_added` BEFORE any future sell consumes it,
    # so the chain propagates to all downstream matches' bases.
    #
    # Forward wash (buy after loss-sell): for each new buy, scan recent
    # loss-matches in the wash window and disallow any unwashed losses
    # whose security matches and whose scope allows.
    #
    # Backward wash (buy before loss-sell): for each new loss-match,
    # scan the open lots queue for a recent buy in the window. The
    # critical point is that for the BACKWARD case we may also need to
    # surface a wash even when the prior buy's lot has been fully
    # consumed by an earlier sell — IRS treats it as a wash regardless.
    # In that case we mark the disallowance but can't roll basis into a
    # consumed lot; the wash_sale_disallowed_captured tile reflects that.
    sortable_txns = []
    for t in transactions:
        sec_id = t.get("plaid_security_id")
        if not sec_id:
            continue
        ttype = (t.get("type") or "").lower()
        if ttype not in ("buy", "sell"):
            continue
        sortable_txns.append(t)
    sortable_txns.sort(key=lambda t: (
        t["date"], 0 if (t.get("type") or "").lower() == "buy" else 1,
        t.get("plaid_investment_transaction_id") or "",
    ))

    matches: list[Match] = []
    # Sells that couldn't be fully matched to a buy lot even after the
    # cross-account transfer reconciliation pass. Previously these shares
    # were silently dropped — the sell's proceeds and any gain vanished
    # from Form 8949, understating realized gains. We now (a) emit a
    # zero-basis synthetic match for the unmatched shares (the IRS
    # treatment for unknown basis is $0 → fully taxable proceeds, the
    # conservative default) and (b) record the shortfall here so the
    # router/UI can flag "N shares had no matched basis — verify import".
    unmatched_sells: list[dict] = []
    open_lots_by_group: dict[tuple, deque[Lot]] = {}
    # Symbol label cache, derived from the first txn that has one.
    symbol_labels: dict[str, str] = {}
    for t in sortable_txns:
        sec_id = t["plaid_security_id"]
        if t.get("symbol") and sec_id not in symbol_labels:
            symbol_labels[sec_id] = t["symbol"]

    def _label(sec_id: str) -> str:
        return symbol_labels.get(sec_id, sec_id)

    def _scope_allows(loss_account_id, replacement_account_id) -> bool:
        """Check the configured wash-sale scope against this pairing."""
        if wash_sale_scope == WASH_SCOPE_PER_ACCOUNT:
            return loss_account_id == replacement_account_id
        if wash_sale_scope == WASH_SCOPE_SELECTED and wash_sale_account_ids:
            return replacement_account_id in wash_sale_account_ids
        return True  # ALL_ACCOUNTS (or SELECTED with no set → fall through)

    for t in sortable_txns:
        date = t["date"]
        sec_id = t["plaid_security_id"]
        ttype = t["type"].lower()
        acct_id = t.get("account_id")
        qty = abs(float(t.get("quantity") or 0))
        price = float(t.get("price") or 0)
        fees = float(t.get("fees") or 0)
        if qty <= 0 or price <= 0:
            continue
        txn_id = t.get("plaid_investment_transaction_id")

        if ttype == "buy":
            cost_per_share = price + (fees / qty if qty > 0 else 0)
            new_lot = Lot(
                buy_date=date,
                quantity=qty,
                cost_per_share=cost_per_share,
                plaid_txn_id=txn_id,
                account_id=acct_id,
            )

            # Forward wash: this buy may disallow recent loss matches
            # whose sell happened within 30 days BEFORE this buy date.
            # The disallowed loss goes into THIS new lot's basis, so
            # any future sell that consumes this lot will see the
            # inflated basis (chain propagation).
            wash_window_start = date - datetime.timedelta(days=WASH_WINDOW_DAYS)
            # Collect the losses inside the window (matches are appended in
            # chronological order, so walk back until past the window), then
            # hand this buy's shares to the EARLIEST loss first, the way
            # brokers allocate replacement shares.
            window_losses = []
            for prior in reversed(matches):
                if prior.sell_date < wash_window_start:
                    break
                if prior.symbol != _label(sec_id):
                    # Symbol-label is set per security — same sec_id
                    # always produces same label. So this check works
                    # for security identity at the labeling layer.
                    continue
                if prior.gain_loss >= 0 or prior.account_id in tax_advantaged_account_ids:
                    continue
                if prior.wash_sale_washed_quantity >= prior.quantity - 1e-9:
                    continue  # every sold share already has a replacement
                if not _scope_allows(prior.account_id, acct_id):
                    continue
                # Skip if this buy IS the originating buy of the loss
                # match (can't be a "replacement" for itself).
                if txn_id and txn_id == prior.buy_txn_id:
                    continue
                window_losses.append(prior)
            for prior in reversed(window_losses):
                if _lot_replacement_capacity(new_lot) <= 1e-9:
                    break  # this buy's shares are all used as replacements
                _apply_wash(prior, new_lot, txn_id, acct_id)

            open_lots_by_group.setdefault((acct_id, sec_id), deque()).append(new_lot)

        elif ttype == "sell":
            remaining = qty
            proceeds_per_share = price - (fees / qty if qty > 0 else 0)
            new_matches: list[Match] = []
            lots = open_lots_by_group.setdefault((acct_id, sec_id), deque())

            # FIFO from this account's lot queue. Basis includes any
            # disallowed_basis_added that was rolled in by prior wash
            # detections.
            while remaining > 1e-9 and lots:
                lot = lots[0]
                take = min(remaining, lot.quantity)
                basis_per_share = lot.cost_per_share + (
                    lot.disallowed_basis_added / lot.quantity if lot.quantity > 0 else 0
                )
                match_proceeds = take * proceeds_per_share
                match_basis = take * basis_per_share
                holding = (date - lot.buy_date).days
                m = Match(
                    symbol=_label(sec_id),
                    sell_date=date,
                    buy_date=lot.buy_date,
                    quantity=take,
                    proceeds=round(match_proceeds, 2),
                    basis=round(match_basis, 2),
                    gain_loss=round(match_proceeds - match_basis, 2),
                    holding_period_days=holding,
                    term="LT" if holding >= LT_DAYS else "ST",
                    sell_txn_id=txn_id,
                    buy_txn_id=lot.plaid_txn_id,
                    account_id=acct_id,
                )
                matches.append(m)
                new_matches.append(m)
                lot.quantity -= take
                _drain_wash(lot, take, tax_advantaged_account_ids)
                if lot.quantity <= 1e-9:
                    lots.popleft()
                remaining -= take

            # Cross-account transfer reconciliation: if still oversold,
            # pull from other accounts' open lots (existing helper).
            if remaining > 1e-9:
                cross_pulled = _consume_from_other_accounts(
                    sell_qty_remaining=remaining,
                    sell_account_id=acct_id,
                    sec_id=sec_id,
                    sell_date=date,
                    sell_txn_id=txn_id,
                    proceeds_per_share=proceeds_per_share,
                    symbol_label=_label(sec_id),
                    open_lots_by_group=open_lots_by_group,
                    matches=matches,
                    tax_advantaged_account_ids=tax_advantaged_account_ids,
                )
                # Pulled matches are appended to `matches` (and we want
                # them in `new_matches` too for backward-wash scanning).
                # The helper appends to `matches`; copy the tail.
                added_count = len(matches) - len(new_matches) - sum(
                    1 for _ in []  # placeholder; matches.copy() below
                )
                # Simpler: collect all matches added since this sell
                # started by re-scanning matches[-N:] where N is the
                # number added in both the local FIFO and cross-account.
                while len(new_matches) < (
                    len([m for m in matches if m.sell_txn_id == txn_id])
                ):
                    # Find the next match for this sell that's not yet
                    # in new_matches (cross-account additions).
                    for m_candidate in matches:
                        if m_candidate.sell_txn_id == txn_id and m_candidate not in new_matches:
                            new_matches.append(m_candidate)
                            break
                    else:
                        break
                remaining -= cross_pulled

            # If shares STILL remain unmatched, do NOT silently drop them
            # (that erases the sale's proceeds/gain from the return).
            # Record the shortfall and emit a zero-basis match so the
            # proceeds still land on Form 8949 as fully-taxable gain — the
            # standard IRS treatment when cost basis is unknown. This
            # over-taxes rather than under-reports, which is the safe
            # direction and gives the user a visible flag to fix the data.
            if remaining > 1e-9:
                zb_proceeds = round(remaining * proceeds_per_share, 2)
                zb_match = Match(
                    symbol=_label(sec_id),
                    sell_date=date,
                    buy_date=date,  # unknown acquisition; sell date as placeholder
                    quantity=remaining,
                    proceeds=zb_proceeds,
                    basis=0.0,
                    gain_loss=zb_proceeds,
                    holding_period_days=0,
                    term="ST",  # unknown holding period → conservative ST
                    sell_txn_id=txn_id,
                    buy_txn_id=None,
                    account_id=acct_id,
                )
                matches.append(zb_match)
                new_matches.append(zb_match)
                unmatched_sells.append({
                    "symbol": _label(sec_id),
                    "plaid_security_id": sec_id,
                    "sell_date": date,
                    "account_id": acct_id,
                    "unmatched_quantity": round(remaining, 6),
                    "proceeds": zb_proceeds,
                    "sell_txn_id": txn_id,
                })

            # Backward wash: for each loss match created by this sell,
            # look for a buy of the same security within 30 days BEFORE
            # this sell that's not the originating buy. If found, mark
            # this match as washed and roll into that buy's lot's
            # disallowed_basis_added (if the lot is still open).
            wash_window_start = date - datetime.timedelta(days=WASH_WINDOW_DAYS)
            for m in new_matches:
                if m.gain_loss >= 0 or m.account_id in tax_advantaged_account_ids:
                    continue
                # Search open lots across all accounts for a recent buy
                # in this security. We want the OLDEST qualifying buy
                # in the window so the wash attribution is stable.
                # Every open buy of this security inside the window (oldest
                # first) can serve as a replacement, each share once, until
                # all of this loss's shares are covered.
                candidates = []
                for (a, sid), lot_q in open_lots_by_group.items():
                    if sid != sec_id or not _scope_allows(m.account_id, a):
                        continue
                    for lot in lot_q:
                        if lot.buy_date < wash_window_start:
                            continue
                        if lot.buy_date > date:
                            continue  # forward wash already handled above
                        if lot.plaid_txn_id == m.buy_txn_id:
                            continue  # the originating buy
                        candidates.append(lot)
                candidates.sort(key=lambda lot: lot.buy_date)
                for replacement_lot in candidates:
                    if m.wash_sale_washed_quantity >= m.quantity - 1e-9:
                        break
                    _apply_wash(m, replacement_lot, replacement_lot.plaid_txn_id, replacement_lot.account_id)

    # ── Open positions per (account, security) ──
    # One row per (account, security) pair so the user sees AAPL-in-
    # Robinhood and AAPL-in-IRA as separate rows, matching brokerage
    # 1099-B reporting and per-account FIFO behavior.
    open_positions: list[OpenPosition] = []
    for (acct_id, sec_id), lots in open_lots_by_group.items():
        if not lots:
            continue
        total_qty = sum(l.quantity for l in lots)
        total_basis = sum(
            l.quantity * l.cost_per_share + l.disallowed_basis_added
            for l in lots
        )
        if total_qty <= 0:
            continue
        earliest = min(l.buy_date for l in lots)
        days_held = (as_of - earliest).days
        days_until_lt = max(0, LT_DAYS - days_held)
        symbol_label = next(
            (t.get("symbol") for t in by_account_symbol.get((acct_id, sec_id), []) if t.get("symbol")),
            sec_id,
        )
        open_positions.append(OpenPosition(
            symbol=symbol_label,
            plaid_security_id=sec_id,
            account_id=acct_id,
            quantity=round(total_qty, 6),
            cost_basis=round(total_basis, 2),
            avg_cost_per_share=round(total_basis / total_qty, 4) if total_qty > 0 else 0.0,
            earliest_buy_date=earliest,
            days_held_so_far=days_held,
            days_until_lt=days_until_lt,
            is_long_term=days_until_lt == 0,
        ))

    for m in matches:
        for part in m.wash_sale_replacements:
            part["locked"] = round(part["locked"], 2)
        m.wash_sale_locked = round(sum(p["locked"] for p in m.wash_sale_replacements), 2)

    # ── Aggregate summary ──
    st_gain = sum(m.gain_loss for m in matches if m.term == "ST" and m.gain_loss > 0)
    st_loss = sum(
        m.gain_loss + m.wash_sale_disallowed
        for m in matches if m.term == "ST" and m.gain_loss < 0
    )
    lt_gain = sum(m.gain_loss for m in matches if m.term == "LT" and m.gain_loss > 0)
    lt_loss = sum(
        m.gain_loss + m.wash_sale_disallowed
        for m in matches if m.term == "LT" and m.gain_loss < 0
    )
    wash_disallowed = sum(m.wash_sale_disallowed for m in matches)

    # LOCKED = the replacement shares are still held, so the deduction is still
    # deferred. CAPTURED = they were sold, so the loss flowed into that sale's
    # basis. A fully-closed-out chain reads locked=$0, even though the gross
    # disallowance event sum is large.
    wash_locked = sum(m.wash_sale_locked for m in matches)
    wash_captured = wash_disallowed - wash_locked

    return {
        "matches": matches,
        "open_positions": sorted(
            open_positions, key=lambda p: p.earliest_buy_date,
        ),
        "summary": {
            "st_gain": round(st_gain, 2),
            "st_loss": round(st_loss, 2),
            "st_net": round(st_gain + st_loss, 2),
            "lt_gain": round(lt_gain, 2),
            "lt_loss": round(lt_loss, 2),
            "lt_net": round(lt_gain + lt_loss, 2),
            "wash_sale_disallowed": round(wash_disallowed, 2),
            "wash_sale_disallowed_locked": round(wash_locked, 2),
            "wash_sale_disallowed_captured": round(wash_captured, 2),
            "net_realized": round(st_gain + st_loss + lt_gain + lt_loss, 2),
            "match_count": len(matches),
            "open_position_count": len(open_positions),
        },
        # Sells whose shares had no matched buy lot (see above). Empty in
        # the normal case; non-empty means the import is missing buys and
        # those proceeds were reported at zero basis (fully taxable).
        "unmatched_sells": unmatched_sells,
    }


def _consume_from_other_accounts(
    sell_qty_remaining: float,
    sell_account_id,
    sec_id: str,
    sell_date: datetime.date,
    sell_txn_id: Optional[str],
    proceeds_per_share: float,
    symbol_label: str,
    open_lots_by_group: dict,
    matches: list,
    tax_advantaged_account_ids: frozenset = frozenset(),
) -> float:
    """Pull shares from OTHER accounts' open lots to satisfy a sell
    that overran the local account's inventory. Used to reconcile
    inter-account transfers — when shares move from account A to
    account B, Plaid records the buys and sells on each side but
    doesn't always emit a clean 'transfer' event. The result is
    account B has a sell with no local lot to consume; this function
    finds the source lot in account A and pairs them.

    Strategy: scan every (other_account, sec_id) group with open lots
    of THIS security, sorted by buy date (oldest first — same FIFO
    logic, just across accounts). Consume from each lot until the
    remaining sell quantity is satisfied or no more lots exist.

    Each consumed slice produces a Match with `account_id` set to the
    SELLING account (where the tax event landed) but `buy_txn_id`
    pointing to the source lot — so the audit trail explains where
    the shares came from.

    Returns the quantity actually consumed (may be less than
    sell_qty_remaining if no other accounts had enough open shares).
    """
    consumed = 0.0
    # Find all open-lot groups for the same security in OTHER accounts.
    # Sort by oldest lot's buy date so FIFO across accounts is stable.
    candidate_groups = sorted(
        [
            (a_id, lots)
            for (a_id, s), lots in open_lots_by_group.items()
            if s == sec_id and a_id != sell_account_id and lots
        ],
        key=lambda kv: min(l.buy_date for l in kv[1]) if kv[1] else datetime.date.max,
    )
    for source_acct_id, lots in candidate_groups:
        while sell_qty_remaining > 1e-9 and lots:
            lot = lots[0]
            take = min(sell_qty_remaining, lot.quantity)
            basis_per_share = lot.cost_per_share + (
                lot.disallowed_basis_added / lot.quantity if lot.quantity > 0 else 0
            )
            match_proceeds = take * proceeds_per_share
            match_basis = take * basis_per_share
            holding = (sell_date - lot.buy_date).days
            matches.append(Match(
                symbol=symbol_label,
                sell_date=sell_date,
                buy_date=lot.buy_date,
                quantity=take,
                proceeds=round(match_proceeds, 2),
                basis=round(match_basis, 2),
                gain_loss=round(match_proceeds - match_basis, 2),
                holding_period_days=holding,
                term="LT" if holding >= LT_DAYS else "ST",
                sell_txn_id=sell_txn_id,
                buy_txn_id=lot.plaid_txn_id,
                # account_id = the SELLING account (where the tax
                # event lands). The fact that the lot came from
                # another account is preserved via buy_txn_id.
                account_id=sell_account_id,
            ))
            lot.quantity -= take
            consumed += take
            sell_qty_remaining -= take
            _drain_wash(lot, take, tax_advantaged_account_ids)
            if lot.quantity <= 1e-9:
                lots.popleft()
        if sell_qty_remaining <= 1e-9:
            break
    return consumed


# NOTE: _find_replacement_buy() lived here — an orphaned helper from the
# earlier pass-1-FIFO-then-pass-2-wash design. The current interleaved pass
# does forward+backward wash detection inline (see compute_realized_pnl),
# so nothing called it. Removed along with the dead buys_by_* indexes it
# relied on.


def estimate_tax_owed(
    summary: dict,
    ordinary_marginal_rate: float = 0.22,
    ltcg_rate: float = 0.15,
    state_rate: float = 0.0425,
) -> dict:
    """Rough estimated tax owed on YTD realized trading activity.

    ST gains tax at ordinary marginal + state.
    LT gains tax at federal LTCG bracket + state (most states tax LTCG
    as ordinary; MI does — that's the conservative default).
    Net losses (after wash-sale adjustments) offset other gains first,
    then up to $3,000/yr against ordinary income; excess carries
    forward (not modeled here — see the capital-loss carryover tracker
    on the Investments page for the carryover ledger).

    Returns a dict with the per-component tax owed plus a single
    estimated_tax_total the UI can surface as the headline number.
    """
    st_net = summary.get("st_net", 0)
    lt_net = summary.get("lt_net", 0)

    # Net ST and LT against each other before computing tax.
    # ST gains can be reduced by LT losses and vice versa per IRS netting.
    net_st = st_net
    net_lt = lt_net
    if net_st > 0 and net_lt < 0:
        offset = min(net_st, -net_lt)
        net_st -= offset
        net_lt += offset
    elif net_lt > 0 and net_st < 0:
        offset = min(net_lt, -net_st)
        net_lt -= offset
        net_st += offset

    # Apply ordinary-income offset cap on net losses ($3,000/yr).
    NET_LOSS_CAP = 3000.0
    if net_st + net_lt < 0:
        # Net loss — only first $3k is currently deductible against
        # ordinary income; the rest carries forward (tracked separately).
        deductible_loss = max(net_st + net_lt, -NET_LOSS_CAP)
        st_tax = deductible_loss * (ordinary_marginal_rate + state_rate)  # negative = refund-side savings
        return {
            "st_tax_federal": round(deductible_loss * ordinary_marginal_rate, 2),
            "st_tax_state": round(deductible_loss * state_rate, 2),
            "lt_tax_federal": 0.0,
            "lt_tax_state": 0.0,
            "estimated_tax_total": round(st_tax, 2),
            "carryover_to_next_year": round((net_st + net_lt) - deductible_loss, 2),
        }

    st_tax_fed = max(0.0, net_st) * ordinary_marginal_rate
    st_tax_state = max(0.0, net_st) * state_rate
    lt_tax_fed = max(0.0, net_lt) * ltcg_rate
    lt_tax_state = max(0.0, net_lt) * state_rate

    return {
        "st_tax_federal": round(st_tax_fed, 2),
        "st_tax_state": round(st_tax_state, 2),
        "lt_tax_federal": round(lt_tax_fed, 2),
        "lt_tax_state": round(lt_tax_state, 2),
        "estimated_tax_total": round(
            st_tax_fed + st_tax_state + lt_tax_fed + lt_tax_state, 2
        ),
        "carryover_to_next_year": 0.0,
    }


def lt_savings_per_position(
    open_positions: list[OpenPosition],
    current_prices: dict[str, float],  # symbol → price
    ordinary_marginal_rate: float = 0.22,
    ltcg_rate: float = 0.15,
    state_rate: float = 0.0425,
) -> list[dict]:
    """For each open position currently sitting at a gain, compute the
    tax-savings dollar amount if you HOLD until long-term vs sell today
    (assuming current price holds). The killer-feature input for the
    'days until LT' tile.

    Returns sorted descending by savings amount so the UI can surface
    the highest-leverage ones first.
    """
    out = []
    for p in open_positions:
        if p.is_long_term:
            continue  # already LT
        price = current_prices.get(p.symbol)
        if not price or price <= 0:
            continue
        proceeds = p.quantity * price
        gain = proceeds - p.cost_basis
        if gain <= 0:
            continue  # only positive gains have a savings opportunity
        st_tax = gain * (ordinary_marginal_rate + state_rate)
        lt_tax = gain * (ltcg_rate + state_rate)
        savings = st_tax - lt_tax
        out.append({
            "symbol": p.symbol,
            "quantity": p.quantity,
            "current_price": price,
            "current_value": round(proceeds, 2),
            "cost_basis": p.cost_basis,
            "unrealized_gain": round(gain, 2),
            "days_until_lt": p.days_until_lt,
            "tax_if_sold_today": round(st_tax, 2),
            "tax_if_held_to_lt": round(lt_tax, 2),
            "savings_from_holding": round(savings, 2),
        })
    return sorted(out, key=lambda r: -r["savings_from_holding"])


def summary_from_matches(matches: list, open_count: int) -> dict:
    """Re-aggregate the summary numbers from a (possibly filtered)
    list of matches. Mirrors the logic at the bottom of
    compute_realized_pnl so the per-account view stays internally
    consistent.
    """
    st_gain = sum(m.gain_loss for m in matches if m.term == "ST" and m.gain_loss > 0)
    st_loss = sum(
        m.gain_loss + m.wash_sale_disallowed
        for m in matches if m.term == "ST" and m.gain_loss < 0
    )
    lt_gain = sum(m.gain_loss for m in matches if m.term == "LT" and m.gain_loss > 0)
    lt_loss = sum(
        m.gain_loss + m.wash_sale_disallowed
        for m in matches if m.term == "LT" and m.gain_loss < 0
    )
    wash = sum(m.wash_sale_disallowed for m in matches)
    wash_locked = sum(m.wash_sale_locked for m in matches)
    wash_captured = wash - wash_locked
    return {
        "st_gain": round(st_gain, 2),
        "st_loss": round(st_loss, 2),
        "st_net": round(st_gain + st_loss, 2),
        "lt_gain": round(lt_gain, 2),
        "lt_loss": round(lt_loss, 2),
        "lt_net": round(lt_gain + lt_loss, 2),
        "wash_sale_disallowed": round(wash, 2),
        "wash_sale_disallowed_locked": round(wash_locked, 2),
        "wash_sale_disallowed_captured": round(wash_captured, 2),
        "net_realized": round(st_gain + st_loss + lt_gain + lt_loss, 2),
        "match_count": len(matches),
        "open_position_count": open_count,
    }


# ─── Pre-flight sell simulation ─────────────────────────────────────

HYPOTHETICAL_TXN_ID = "__HYPOTHETICAL__"


def simulate_hypothetical_sell(
    transactions: list[dict],
    plaid_security_id: str,
    quantity: float,
    price: float,
    sell_date: Optional[datetime.date] = None,
    ordinary_marginal_rate: float = 0.22,
    ltcg_rate: float = 0.15,
    state_rate: float = 0.0425,
    wash_sale_scope: str = WASH_SCOPE_ALL_ACCOUNTS,
    account_id: Optional[int] = None,
    tax_advantaged_account_ids: frozenset = frozenset(),
    report_account_id: Optional[int] = None,
    tax_year: Optional[int] = None,
) -> dict:
    """Run the realized-P&L calculator twice — once with the existing
    transaction history, once with a hypothetical sell appended — and
    diff the results. Lets the UI show "if you sell 10 shares of AAPL
    today, here's the tax impact + wash sale risk before you place the
    trade in your broker."

    `account_id` is where the shares are sold from. The summaries and the tax
    cover what the Trading Tax page covers: sales in `tax_year` (None = all
    years), outside `tax_advantaged_account_ids`, and only in
    `report_account_id` when given. Pass every account's transactions, so a
    replacement buy in any of them still washes the sale.

    Returns:
      {
        'baseline': {summary, tax},          # current state
        'with_hypothetical': {summary, tax}, # current state + the sell
        'delta': {
            'tax_added': float,              # additional tax owed
            'st_added': float,               # new ST gain/loss generated
            'lt_added': float,               # new LT gain/loss generated
            'wash_sale_added': float,        # disallowed loss if any
        },
        'matches': [Match dicts],            # the new sell's matches
        'wash_sale_triggered': bool,
        'wash_sale_warning': str | None,     # human-readable explanation
        'recommendation': str,               # 'proceed' | 'caution' | 'avoid'
        'recommendation_note': str,
      }

    Business logic for `recommendation`:
      - 'avoid' when the sell triggers a wash sale that disallows >$100
        of loss (the user is throwing away a deduction)
      - 'caution' when the new tax adds > $1k of liability OR when the
        position would otherwise become LT within 30 days
      - 'proceed' otherwise
    """
    if sell_date is None:
        sell_date = datetime.date.today()

    # Find the symbol label for the security so the matches read nicely.
    symbol = plaid_security_id
    earliest_buy_for_symbol = None
    for t in transactions:
        if t.get("plaid_security_id") == plaid_security_id:
            if t.get("symbol"):
                symbol = t["symbol"]
            if (t.get("type") or "").lower() == "buy":
                if earliest_buy_for_symbol is None or t["date"] < earliest_buy_for_symbol:
                    earliest_buy_for_symbol = t["date"]

    def in_view(aid) -> bool:
        return aid not in tax_advantaged_account_ids and report_account_id in (None, aid)

    def summarize(pnl: dict) -> dict:
        return summary_from_matches(
            [m for m in pnl["matches"]
             if m.sell_txn_id == HYPOTHETICAL_TXN_ID
             or (in_view(m.account_id) and tax_year in (None, m.sell_date.year))],
            open_count=sum(in_view(p.account_id) for p in pnl["open_positions"]),
        )

    baseline = compute_realized_pnl(
        transactions, as_of=sell_date, wash_sale_scope=wash_sale_scope,
        tax_advantaged_account_ids=tax_advantaged_account_ids,
    )
    baseline_summary = summarize(baseline)
    baseline_tax = estimate_tax_owed(
        baseline_summary,
        ordinary_marginal_rate=ordinary_marginal_rate,
        ltcg_rate=ltcg_rate,
        state_rate=state_rate,
    )

    hypothetical_txn = {
        "date": sell_date,
        "type": "sell",
        "quantity": float(quantity),
        "price": float(price),
        "fees": 0.0,
        "plaid_security_id": plaid_security_id,
        "symbol": symbol,
        "plaid_investment_transaction_id": HYPOTHETICAL_TXN_ID,
        "account_id": account_id,
    }
    with_hypo = compute_realized_pnl(
        transactions + [hypothetical_txn],
        as_of=sell_date,
        wash_sale_scope=wash_sale_scope,
        tax_advantaged_account_ids=tax_advantaged_account_ids,
    )
    with_hypo_summary = summarize(with_hypo)
    with_hypo_tax = estimate_tax_owed(
        with_hypo_summary,
        ordinary_marginal_rate=ordinary_marginal_rate,
        ltcg_rate=ltcg_rate,
        state_rate=state_rate,
    )

    # Isolate the matches that came from the hypothetical sell.
    hypo_matches = [
        m for m in with_hypo["matches"]
        if m.sell_txn_id == HYPOTHETICAL_TXN_ID
    ]
    wash_sale_added = sum(m.wash_sale_disallowed for m in hypo_matches)
    st_added = sum(
        m.gain_loss for m in hypo_matches if m.term == "ST"
    )
    lt_added = sum(
        m.gain_loss for m in hypo_matches if m.term == "LT"
    )
    tax_added = round(
        with_hypo_tax["estimated_tax_total"] - baseline_tax["estimated_tax_total"], 2
    )

    # Build human-readable wash-sale warning.
    wash_warning = None
    if wash_sale_added > 0:
        wash_warning = (
            f"This sell would trigger a wash sale: ${wash_sale_added:,.0f} of "
            f"the loss is disallowed under IRC §1091 because you bought {symbol} "
            f"within the past 30 days (or are about to). The disallowed loss "
            f"rolls into the basis of the replacement shares — you don't lose "
            f"it permanently, but you can't deduct it on this year's taxes."
        )

    # Recommendation logic.
    rec, rec_note = _classify_recommendation(
        wash_sale_added=wash_sale_added,
        tax_added=tax_added,
        hypo_matches=hypo_matches,
        sell_date=sell_date,
    )

    # Convert dataclass matches to dicts for JSON serialization.
    matches_out = []
    for m in hypo_matches:
        d = {
            "symbol": m.symbol,
            "buy_date": m.buy_date.isoformat(),
            "sell_date": m.sell_date.isoformat(),
            "quantity": m.quantity,
            "proceeds": m.proceeds,
            "basis": m.basis,
            "gain_loss": m.gain_loss,
            "holding_period_days": m.holding_period_days,
            "term": m.term,
            "wash_sale_disallowed": m.wash_sale_disallowed,
        }
        matches_out.append(d)

    return {
        "symbol": symbol,
        "quantity": float(quantity),
        "price": float(price),
        "sell_date": sell_date.isoformat(),
        "baseline": {
            "summary": baseline_summary,
            "tax": baseline_tax,
        },
        "with_hypothetical": {
            "summary": with_hypo_summary,
            "tax": with_hypo_tax,
        },
        "delta": {
            "tax_added": tax_added,
            "st_added": round(st_added, 2),
            "lt_added": round(lt_added, 2),
            "wash_sale_added": round(wash_sale_added, 2),
        },
        "matches": matches_out,
        "wash_sale_triggered": wash_sale_added > 0,
        "wash_sale_warning": wash_warning,
        "recommendation": rec,
        "recommendation_note": rec_note,
    }


def _classify_recommendation(
    wash_sale_added: float,
    tax_added: float,
    hypo_matches: list[Match],
    sell_date: datetime.date,
) -> tuple[str, str]:
    """Three-tier classification: proceed / caution / avoid.

    Reasoning logged in `note` so the UI can surface it.
    """
    # Worst case: throwing away a meaningful deduction.
    if wash_sale_added >= 100:
        return (
            "avoid",
            f"Sell triggers a wash sale on ${wash_sale_added:,.0f} of loss. "
            f"Wait at least 31 days after your most recent buy to preserve the "
            f"deduction this tax year."
        )

    # Check if the position is close to long-term — selling now would
    # convert what could be LTCG into ST ordinary income.
    short_term_close_to_lt = []
    for m in hypo_matches:
        if m.term == "ST" and m.gain_loss > 0:
            days_to_lt = LT_DAYS - m.holding_period_days
            if 0 < days_to_lt <= 30:
                short_term_close_to_lt.append((m, days_to_lt))
    if short_term_close_to_lt:
        soonest = min(short_term_close_to_lt, key=lambda x: x[1])
        return (
            "caution",
            f"This is a short-term gain — but the lot bought "
            f"{soonest[0].buy_date.isoformat()} converts to long-term in "
            f"{soonest[1]} day{'s' if soonest[1] != 1 else ''}. Holding that long "
            f"would tax this gain at the lower LTCG rate instead of ordinary."
        )

    # Big absolute tax hit deserves a heads-up, even if mechanically clean.
    if tax_added >= 1000:
        return (
            "caution",
            f"This sell adds ~${tax_added:,.0f} in tax owed. Consider whether "
            f"your YTD estimated tax payments cover the new liability — you "
            f"may need to send a quarterly Form 1040-ES payment to avoid an "
            f"underpayment penalty."
        )

    # Net loss case: actually a useful TLH opportunity (assuming no wash).
    total_gain_loss = sum(m.gain_loss for m in hypo_matches)
    if total_gain_loss < 0 and wash_sale_added == 0:
        return (
            "proceed",
            f"This sell realizes a ${-total_gain_loss:,.0f} loss with no wash-sale "
            f"trigger — useful for tax-loss harvesting against other gains. The "
            f"first $3k of net annual loss offsets ordinary income; excess "
            f"carries forward."
        )

    return (
        "proceed",
        "No wash-sale risk and modest tax impact. Routine sell."
    )


# ─── Aggregations: winners / losers / per-symbol ────────────────────


def aggregate_by_symbol(matches: list) -> list[dict]:
    """Roll up matches per ticker. One row per symbol with trade count,
    ST / LT realized split, and wash-sale disallowed total. Sorted by
    absolute realized $ desc so the user's eye lands on the biggest
    movers (winners or losers).

    The realized figures add disallowed losses back, like the summary's
    net_realized, so the rows add up to it. A disallowed loss is already in
    the replacement shares' basis: left in here too, it would be counted
    again when those shares are sold.
    """
    bucket: dict[str, dict] = {}
    for m in matches:
        sym = m.symbol
        if sym not in bucket:
            bucket[sym] = {
                "symbol": sym,
                "trade_count": 0,
                "shares_total": 0.0,
                "realized": 0.0,
                "st_realized": 0.0,
                "lt_realized": 0.0,
                "wash_disallowed": 0.0,
                "wash_locked": 0.0,
            }
        b = bucket[sym]
        b["trade_count"] += 1
        b["shares_total"] += m.quantity
        counted = m.gain_loss + m.wash_sale_disallowed
        b["realized"] += counted
        b["wash_disallowed"] += m.wash_sale_disallowed
        b["wash_locked"] += m.wash_sale_locked
        if m.term == "ST":
            b["st_realized"] += counted
        else:
            b["lt_realized"] += counted
    out = []
    for b in bucket.values():
        out.append({
            **b,
            "shares_total": round(b["shares_total"], 4),
            "realized": round(b["realized"], 2),
            "st_realized": round(b["st_realized"], 2),
            "lt_realized": round(b["lt_realized"], 2),
            "wash_disallowed": round(b["wash_disallowed"], 2),
            "wash_locked": round(b["wash_locked"], 2),
        })
    out.sort(key=lambda r: -abs(r["realized"]))
    return out


def top_winners_losers(by_symbol: list[dict], limit: int = 5) -> dict:
    """Split a by-symbol aggregation into top winners (positive
    realized) and top losers (negative realized), each sorted by
    magnitude. Symbols with realized == 0 (closed flat) drop out."""
    winners = sorted(
        [r for r in by_symbol if r["realized"] > 0],
        key=lambda r: -r["realized"],
    )[:limit]
    losers = sorted(
        [r for r in by_symbol if r["realized"] < 0],
        key=lambda r: r["realized"],
    )[:limit]
    return {"winners": winners, "losers": losers}


# ─── Quarterly estimated tax pacing ─────────────────────────────────


# Federal quarterly estimated-tax due dates per IRS Form 1040-ES.
# Q1: Apr 15 (covers Jan-Mar), Q2: Jun 15 (covers Apr-May),
# Q3: Sep 15 (covers Jun-Aug), Q4: Jan 15 next year (covers Sep-Dec).
# The "covered period" is what we use to determine cumulative
# obligation as of each deadline.
_QUARTERS = [
    ("Q1", 4, 15, 4),    # by Apr 15: have 4/12 of year covered
    ("Q2", 6, 15, 6),    # by Jun 15: 6/12
    ("Q3", 9, 15, 9),    # by Sep 15: 9/12
    ("Q4", 1, 15, 12),   # by Jan 15 NEXT year: 12/12
]


def compute_quarterly_pacing(
    ytd_tax_owed: float,
    as_of: datetime.date,
    year: int,
) -> dict:
    """Project full-year tax owed from YTD pace and tell the user where
    they stand against IRS quarterly safe-harbor requirements.

    Strategy: linear extrapolation. If we're 100 days into the year and
    YTD tax = $5,000, projected full-year = $5000 / (100/365) ≈ $18,250.
    Quarterly obligation = projected / 4.

    For each quarter, mark whether the deadline has passed. If passed,
    cumulative obligation by that deadline = projected * (months_covered/12).
    Whether the user actually paid is unknown to Tusk Ledger — we surface
    the obligation and let them reconcile.

    The $1,000 underpayment-penalty threshold triggers if total tax
    owed at filing > $1,000 AND user hasn't met safe harbor (paid 90%
    of current-year OR 110% of prior-year through withholding +
    estimated payments). Conservative simplification: flag risk when
    projected > $1,000.
    """
    year_start = datetime.date(year, 1, 1)
    year_end = datetime.date(year, 12, 31)
    days_into_year = max(1, (as_of - year_start).days + 1)
    days_in_year = (year_end - year_start).days + 1
    fraction_elapsed = min(1.0, days_into_year / days_in_year)

    # Linear projection. Conservative: if we're early in the year and
    # tax is $0, projected stays $0 (no division explosion).
    if ytd_tax_owed <= 0 or fraction_elapsed <= 0:
        projected_full_year = 0.0
    else:
        projected_full_year = ytd_tax_owed / fraction_elapsed
    quarterly_amount = projected_full_year / 4

    # Walk the quarter list. Q4 is in the NEXT calendar year (Jan 15).
    quarters_out = []
    for label, mm, dd, months_covered in _QUARTERS:
        deadline_year = year + 1 if label == "Q4" else year
        deadline = datetime.date(deadline_year, mm, dd)
        passed = as_of >= deadline
        cumulative_obligation = round(
            projected_full_year * (months_covered / 12), 2
        )
        quarters_out.append({
            "label": label,
            "deadline": deadline.isoformat(),
            "passed": passed,
            "cumulative_obligation": cumulative_obligation,
            "incremental_obligation": round(quarterly_amount, 2),
        })

    underpayment_risk = projected_full_year > 1000.0

    return {
        "ytd_tax_owed": round(ytd_tax_owed, 2),
        "as_of": as_of.isoformat(),
        "year": year,
        "fraction_elapsed": round(fraction_elapsed, 3),
        "projected_full_year_tax": round(projected_full_year, 2),
        "quarterly_amount": round(quarterly_amount, 2),
        "quarters": quarters_out,
        "underpayment_risk": underpayment_risk,
        "underpayment_threshold": 1000.0,
        "note": (
            "Linear projection from YTD trading-tax. Doesn't account for "
            "withholding from your paycheck — if your W-2 withholding "
            "already covers 90% of current-year tax (or 110% of prior-"
            "year tax) you're in safe harbor and quarterly payments "
            "aren't required. Use this as a heads-up, not as filing advice."
        ),
    }


# ─── Form 8949 line items ───────────────────────────────────────────


def build_form_8949_rows(matches: list) -> list[dict]:
    """Convert matches into Form 8949 line items. The IRS form has
    columns:
      (a) Description of property — symbol + share count
      (b) Date acquired
      (c) Date sold
      (d) Proceeds
      (e) Cost or other basis
      (f) Code(s) — 'W' for wash sales
      (g) Amount of adjustment — disallowed loss (positive)
      (h) Gain or loss — proceeds - basis + adjustment

    Box A (short-term covered) vs Box D (long-term covered) on Form
    8949 is determined by Term. We tag it for the export so the
    accountant can split into the right form section.
    """
    rows = []
    for m in matches:
        adjustment = m.wash_sale_disallowed
        # Reported gain/loss = (proceeds - basis) + adjustment
        # For a -$200 loss with $200 wash → reported = $0
        reported_gain_loss = round(m.gain_loss + adjustment, 2)
        rows.append({
            "form_box": "A" if m.term == "ST" else "D",
            "term": m.term,
            "description": f"{m.quantity:.4f} sh {m.symbol}".rstrip("0").rstrip("."),
            "date_acquired": m.buy_date.isoformat(),
            "date_sold": m.sell_date.isoformat(),
            "proceeds": round(m.proceeds, 2),
            "basis": round(m.basis, 2),
            "code": "W" if adjustment > 0 else "",
            "adjustment": round(adjustment, 2) if adjustment > 0 else 0.0,
            "gain_loss": reported_gain_loss,
        })
    return rows


# ─── Tax-loss harvesting candidate finder ───────────────────────────


# Replacement-security lookup for the most common funds. Each entry
# pairs an "if you sell THIS, consider buying THAT" suggestion that
# maintains exposure without triggering a wash sale (different fund
# tracking a different index → not substantially identical per the
# IRS test). Conservative: only includes pairs that are widely
# regarded as not-substantially-identical. The user can override.
_REPLACEMENT_PAIRS: dict[str, str] = {
    # US broad market — different indexes, different fund families
    "VTI": "ITOT",  # Vanguard Total Mkt → iShares Core Total Mkt
    "ITOT": "VTI",
    "VOO": "SPLG",  # Vanguard S&P 500 → SPDR S&P 500 (low-fee)
    "SPLG": "VOO",
    "SPY": "IVV",   # SPY → iShares Core S&P 500 (different family)
    "IVV": "SPY",
    "FXAIX": "VOO", # Fidelity 500 → Vanguard S&P 500 ETF
    # Bonds — different aggregate indexes
    "BND": "AGG",
    "AGG": "BND",
    "VBTLX": "AGG",
    # International
    "VXUS": "IXUS",
    "IXUS": "VXUS",
    "VEA": "IDEV",
    "IDEV": "VEA",
    # Tech sector
    "QQQ": "VGT",   # Nasdaq-100 → Vanguard Information Tech
    "VGT": "QQQ",
    # Small cap
    "VB": "IJR",
    "IJR": "VB",
}


def harvest_candidates(
    open_positions: list,
    current_prices: dict,
    recent_buy_dates: dict,
    as_of: Optional[datetime.date] = None,
    ordinary_marginal_rate: float = 0.22,
    ltcg_rate: float = 0.15,
    state_rate: float = 0.0425,
) -> list[dict]:
    """Identify tax-loss-harvesting opportunities.

    A candidate is an open position currently sitting at an unrealized
    LOSS (current_value < cost_basis). The harvested loss offsets
    realized gains dollar-for-dollar plus up to $3k of ordinary income
    if it exceeds gains. ST losses are more valuable than LT (ST
    offsets at the higher ordinary rate).

    Args:
      open_positions: list of OpenPosition records (already filtered
        to taxable accounts is the caller's job — TLH only helps in
        taxable; loss in IRA/401k is wasted).
      current_prices: symbol → today's price (from Holdings table).
      recent_buy_dates: symbol → most-recent-buy date within past 30
        days (used for wash-sale safety check). None or absent if no
        recent buy.
      as_of: today's date. Defaults to today.

    Each candidate dict carries:
      - symbol, account_id, account_name (from OpenPosition)
      - quantity, cost_basis, current_value, unrealized_loss
      - days_held, term, days_until_lt
      - estimated_tax_savings (loss × applicable marginal rate)
      - wash_sale_risk: True if a buy of this symbol in past 30 days
        would self-disallow the harvested loss
      - suggested_replacement: ticker (or None)
      - notes: human-readable framing
    """
    if as_of is None:
        as_of = datetime.date.today()

    out = []
    for p in open_positions:
        price = current_prices.get(p.symbol)
        if not price or price <= 0:
            continue
        current_value = p.quantity * price
        unrealized_loss = current_value - p.cost_basis  # negative when at loss
        if unrealized_loss >= 0:
            continue  # at break-even or gain — not a harvest opportunity

        loss_amount = abs(unrealized_loss)
        # Tax savings depends on whether the loss is ST or LT. ST offsets
        # ST gains at ordinary marginal; LT offsets LT gains at LTCG rate.
        # If the user has no gains in that bucket, the loss caps at $3k
        # against ordinary income (per IRS); we don't model that here at
        # the per-candidate level since we don't know other-position
        # context — caller can adjust in aggregate.
        if p.is_long_term:
            applicable_rate = ltcg_rate + state_rate
            term = "LT"
        else:
            applicable_rate = ordinary_marginal_rate + state_rate
            term = "ST"
        estimated_tax_savings = loss_amount * applicable_rate

        wash_risk = p.symbol in recent_buy_dates and (
            (as_of - recent_buy_dates[p.symbol]).days <= WASH_WINDOW_DAYS
        )

        replacement = _REPLACEMENT_PAIRS.get(p.symbol)

        # Note framing — pick the most actionable thing to say.
        notes_parts = []
        if wash_risk:
            recent_date = recent_buy_dates[p.symbol]
            days_ago = (as_of - recent_date).days
            notes_parts.append(
                f"⚠ Wash risk: bought {p.symbol} {days_ago} days ago. "
                f"Wait {WASH_WINDOW_DAYS - days_ago + 1} more days or harvest will self-disallow."
            )
        if not p.is_long_term and 0 < p.days_until_lt <= 30:
            notes_parts.append(
                f"⏳ {p.days_until_lt} days from LT — ST harvest still available "
                f"but the window is closing."
            )
        if replacement:
            notes_parts.append(
                f"Suggested replacement: {replacement} (different fund, "
                f"not substantially identical — preserves exposure)."
            )
        else:
            notes_parts.append(
                "No automatic replacement suggested — pick a similar but "
                "not-substantially-identical alternative if you want "
                "continued exposure."
            )

        out.append({
            "symbol": p.symbol,
            "plaid_security_id": p.plaid_security_id,
            "account_id": p.account_id,
            "quantity": p.quantity,
            "cost_basis": round(p.cost_basis, 2),
            "current_value": round(current_value, 2),
            "current_price": round(price, 4),
            "unrealized_loss": round(loss_amount, 2),
            "term": term,
            "days_held": p.days_held_so_far,
            "days_until_lt": p.days_until_lt,
            "is_long_term": p.is_long_term,
            "estimated_tax_savings": round(estimated_tax_savings, 2),
            "wash_sale_risk": wash_risk,
            "suggested_replacement": replacement,
            "notes": " ".join(notes_parts),
        })
    # Sort by estimated tax savings descending — biggest opportunity
    # at the top.
    return sorted(out, key=lambda c: -c["estimated_tax_savings"])


# ─── Wash-sale watch (forward-looking) ───────────────────────────────────
# The rest of this module reports wash sales AFTER they happen. The watch
# answers the question a trader has BEFORE acting: "what must I not buy
# back, until when, and what can't I sell at a loss yet?" It is pure:
# the router gathers inputs, this function only reasons over them.
#
# Three sources feed it:
#   1. Recorded loss sales in the last 30 days → "don't rebuy X (in ANY
#      account) until <sell + 31 days>". Rebuying earlier disallows the
#      loss and moves it into the replacement shares' basis.
#   2. Recorded buys in the last 30 days of a symbol you hold at a loss →
#      "selling X at a loss before <buy + 31 days> would wash" (the window
#      runs backward too).
#   3. Trades the broker hasn't reported yet. Plaid often delivers a
#      broker's holdings a day or more before its transactions. When an
#      account's holdings are fresh but its trade history lags, a position
#      that shrank or vanished is a probable unreported SELL and one that
#      grew is a probable unreported BUY (or a transfer in). These are
#      flagged as estimates, with the conservative assumption that the
#      trade happened today.
#
# "Substantially identical" (e.g. two S&P 500 funds from different
# issuers) can't be judged from data; only the same security is matched.

def _next_window_end(day: datetime.date) -> datetime.date:
    """First day a repurchase no longer washes a loss realized on `day`."""
    return day + datetime.timedelta(days=WASH_WINDOW_DAYS + 1)


def build_wash_watch(
    matches: list,
    txns: list[dict],
    open_positions: list,
    holdings: list[dict],
    last_prices: dict,
    accounts: dict,
    as_of: Optional[datetime.date] = None,
    security_types: Optional[dict] = None,
    lag_tolerance_days: int = 1,
    holdings_fresh_days: int = 3,
) -> dict:
    """Forward-looking wash-sale guidance.

    Args:
      matches: Match records (any year) from compute_realized_pnl.
      txns: the same transaction dicts compute_realized_pnl consumed
        (date, type, quantity, price, plaid_security_id, symbol,
        account_id).
      open_positions: OpenPosition records (all accounts) — the ledger's
        view of what is held, derived from recorded trades.
      holdings: broker-reported positions, one dict per (account,
        security): account_id, plaid_security_id, symbol, quantity,
        price, security_type, updated (date the row was last refreshed).
      last_prices: plaid_security_id → last known price, used to value
        positions that no longer appear in holdings.
      accounts: account_id → {"name": str, "tax_bucket": str|None,
        "subtype": str|None}.
      as_of: today.
      security_types: plaid_security_id → Plaid security type, for
        securities that are no longer in holdings (crypto is often absent
        from broker holdings entirely and must never read as "sold").

    Returns a dict with do_not_rebuy, cannot_harvest_yet,
    unreported_trades, data_lag, retirement_accounts, year_end.
    """
    if as_of is None:
        as_of = datetime.date.today()
    window_start = as_of - datetime.timedelta(days=WASH_WINDOW_DAYS)

    def acct_name(aid):
        return (accounts.get(aid) or {}).get("name") or (f"Account {aid}" if aid else "Account")

    advantaged_ids = {
        aid for aid, a in accounts.items()
        if is_tax_advantaged(a.get("tax_bucket"), a.get("subtype"))
    }
    retirement = sorted(acct_name(aid) for aid in advantaged_ids)

    # ── data lag per account: fresh holdings, stale trade history ──
    latest_txn: dict = {}
    for t in txns:
        aid = t.get("account_id")
        if aid is not None and (aid not in latest_txn or t["date"] > latest_txn[aid]):
            latest_txn[aid] = t["date"]
    holdings_updated: dict = {}
    for h in holdings:
        u = h.get("updated")
        if u and (h["account_id"] not in holdings_updated or u > holdings_updated[h["account_id"]]):
            holdings_updated[h["account_id"]] = u
    lagging: dict = {}
    for aid, hu in holdings_updated.items():
        if (as_of - hu).days > holdings_fresh_days:
            continue  # broker positions themselves are stale; can't compare
        # Only brokerage-style accounts whose trades we actually ledger.
        # Retirement plans report contributions and fund exchanges, not
        # buy/sell trades, and manual accounts have no trade feed at all —
        # comparing their positions to a trade ledger is pure noise.
        if aid in advantaged_ids:
            continue
        lt = latest_txn.get(aid)
        if lt is None:
            continue
        if (hu - lt).days > lag_tolerance_days:
            lagging[aid] = lt

    # ── 3. unreported trades: ledger vs broker positions ──
    ledger: dict = {}
    for p in open_positions:
        ledger[(p.account_id, p.plaid_security_id)] = p
    held: dict = {}
    for h in holdings:
        held[(h["account_id"], h["plaid_security_id"])] = h
    sec_meta: dict = {}
    for h in holdings:
        sec_meta.setdefault(h["plaid_security_id"], h)

    def _is_tradeable(sec_type: Optional[str], symbol: Optional[str]) -> bool:
        st = (sec_type or "").lower()
        if st in ("cash", "cryptocurrency"):
            return False  # crypto often isn't in broker holdings at all
        return not (symbol or "").upper().startswith("CUR:")

    unreported = []
    for aid in lagging:
        keys = {k for k in ledger if k[0] == aid} | {k for k in held if k[0] == aid}
        for key in keys:
            p, h = ledger.get(key), held.get(key)
            sec_id = key[1]
            meta = h or sec_meta.get(sec_id) or {}
            symbol = (h or {}).get("symbol") or (p.symbol if p else None) or sec_id
            sec_type = meta.get("security_type") or (security_types or {}).get(sec_id)
            if not _is_tradeable(sec_type, symbol):
                continue
            ledger_qty = p.quantity if p else 0.0
            held_qty = (h or {}).get("quantity") or 0.0
            diff = held_qty - ledger_qty
            price = (h or {}).get("price") or last_prices.get(sec_id) or 0.0
            if abs(diff) * price < 1.0 or abs(diff) <= 1e-6 * max(abs(ledger_qty), 1.0):
                continue
            if diff < 0:
                qty = -diff
                basis = (p.avg_cost_per_share * qty) if p else 0.0
                proceeds = qty * price
                unreported.append({
                    "kind": "sell",
                    "symbol": symbol,
                    "plaid_security_id": sec_id,
                    "account_id": aid,
                    "account_name": acct_name(aid),
                    "quantity": round(qty, 6),
                    "estimated_proceeds": round(proceeds, 2),
                    "estimated_gain_loss": round(proceeds - basis, 2) if p else None,
                    "term": ("LT" if p.is_long_term else "ST") if p else None,
                    "since": (lagging[aid] + datetime.timedelta(days=1)).isoformat() if lagging[aid] else None,
                })
            else:
                # Grew: a buy, or shares moved in from another account. A
                # transfer isn't a purchase for wash purposes; recognise the
                # common case where another account's ledger holds the same
                # quantity and its broker positions no longer show it.
                transfer_from = None
                for (oaid, osec), op in ledger.items():
                    if osec != sec_id or oaid == aid:
                        continue
                    oh = held.get((oaid, osec))
                    o_held = (oh or {}).get("quantity") or 0.0
                    o_fresh = oaid in holdings_updated and (as_of - holdings_updated[oaid]).days <= holdings_fresh_days
                    if (not o_fresh or o_held < op.quantity) and abs(op.quantity - diff) <= 0.01 * max(diff, 1e-9):
                        transfer_from = oaid
                        break
                unreported.append({
                    "kind": "transfer_in" if transfer_from else "buy",
                    "symbol": symbol,
                    "plaid_security_id": sec_id,
                    "account_id": aid,
                    "account_name": acct_name(aid),
                    "quantity": round(diff, 6),
                    "estimated_value": round(diff * price, 2),
                    "transfer_from": acct_name(transfer_from) if transfer_from else None,
                    "since": (lagging[aid] + datetime.timedelta(days=1)).isoformat() if lagging[aid] else None,
                })
    unreported.sort(key=lambda u: (u["kind"] != "sell", u["symbol"]))

    # ── 1. loss sales in the window: don't rebuy ──
    by_sell: dict = {}
    for m in matches:
        if not (window_start < m.sell_date <= as_of) or m.account_id in advantaged_ids:
            continue  # a loss inside a retirement account was never deductible
        key = m.sell_txn_id or (m.symbol, m.sell_date, m.account_id)
        e = by_sell.setdefault(key, {"symbol": m.symbol, "sell_date": m.sell_date,
                                     "account_id": m.account_id, "loss": 0.0, "disallowed": 0.0})
        if m.gain_loss < 0:
            e["loss"] += m.gain_loss
        e["disallowed"] += m.wash_sale_disallowed or 0.0

    do_not_rebuy = []
    for e in by_sell.values():
        if e["loss"] >= -0.005:
            continue
        safe = _next_window_end(e["sell_date"])
        do_not_rebuy.append({
            "symbol": e["symbol"],
            "account_id": e["account_id"],
            "account_name": acct_name(e["account_id"]),
            "sell_date": e["sell_date"].isoformat(),
            "loss": round(-e["loss"], 2),
            "already_washed": round(e["disallowed"], 2),
            "safe_to_rebuy_on": safe.isoformat(),
            "days_left": (safe - as_of).days,
            "crosses_year_end": safe.year > e["sell_date"].year,
            "estimated": False,
        })
    for u in unreported:
        if u["kind"] != "sell" or u["estimated_gain_loss"] is None or u["estimated_gain_loss"] >= 0:
            continue
        # Sold some day after the last reported trade, at the latest today:
        # count the window from today so the advice is never too early.
        safe = _next_window_end(as_of)
        do_not_rebuy.append({
            "symbol": u["symbol"],
            "account_id": u["account_id"],
            "account_name": u["account_name"],
            "sell_date": None,
            "sold_since": u["since"],
            "loss": round(-u["estimated_gain_loss"], 2),
            "already_washed": 0.0,
            "safe_to_rebuy_on": safe.isoformat(),
            "days_left": (safe - as_of).days,
            "crosses_year_end": safe.year > as_of.year,
            "estimated": True,
        })
    # One row per symbol (the latest window wins), summing the losses.
    merged: dict = {}
    for r in sorted(do_not_rebuy, key=lambda r: r["safe_to_rebuy_on"]):
        cur = merged.get(r["symbol"])
        if cur is None:
            merged[r["symbol"]] = {**r, "accounts": [r["account_name"]]}
        else:
            cur.update({k: r[k] for k in ("safe_to_rebuy_on", "days_left", "crosses_year_end")})
            cur["loss"] = round(cur["loss"] + r["loss"], 2)
            cur["already_washed"] = round(cur["already_washed"] + r["already_washed"], 2)
            cur["estimated"] = cur["estimated"] or r["estimated"]
            if r["account_name"] not in cur["accounts"]:
                cur["accounts"].append(r["account_name"])
    do_not_rebuy = sorted(merged.values(), key=lambda r: (r["days_left"], r["symbol"]))

    # ── 2. recent buys that block selling an at-loss position ──
    last_buy: dict = {}
    for t in txns:
        if t.get("type") != "buy" or not (window_start < t["date"] <= as_of):
            continue
        sec = t.get("plaid_security_id")
        if sec not in last_buy or t["date"] > last_buy[sec][0]:
            last_buy[sec] = (t["date"], t.get("account_id"), False)
    for u in unreported:
        if u["kind"] == "buy":
            last_buy[u["plaid_security_id"]] = (as_of, u["account_id"], True)

    taxable_ids = accounts.keys() - advantaged_ids
    cannot_harvest = []
    for sec, (bdate, baid, est) in last_buy.items():
        positions = [p for p in open_positions if p.plaid_security_id == sec and p.account_id in taxable_ids]
        price = (held.get((positions[0].account_id, sec)) or {}).get("price") if positions else None
        price = price or last_prices.get(sec)
        if not positions or not price:
            continue
        loss = sum(min(p.quantity * price - p.cost_basis, 0.0) for p in positions)
        if loss >= -0.5:
            continue
        until = _next_window_end(bdate)
        cannot_harvest.append({
            "symbol": positions[0].symbol,
            "plaid_security_id": sec,
            "accounts": sorted({acct_name(p.account_id) for p in positions}),
            "unrealized_loss": round(-loss, 2),
            "last_buy_date": None if est else bdate.isoformat(),
            "bought_in": acct_name(baid),
            "harvest_ok_on": until.isoformat(),
            "days_left": (until - as_of).days,
            "estimated": est,
        })
    cannot_harvest.sort(key=lambda r: (r["days_left"], r["symbol"]))

    # ── year-end: windows that run into next year ──
    year_end = None
    dec31 = datetime.date(as_of.year, 12, 31)
    if (dec31 - as_of).days <= 45:
        year_end = {
            "year": as_of.year,
            "last_day_to_realize": dec31.isoformat(),
            # Sell on or before this date and you can buy back before New
            # Year without washing; any later loss sale means waiting until
            # January, and an early-January rebuy moves the loss off this
            # year's return.
            "rebuy_inside_year_if_sold_by": (dec31 - datetime.timedelta(days=WASH_WINDOW_DAYS + 1)).isoformat(),
            "days_left": (dec31 - as_of).days,
        }

    return {
        "as_of": as_of.isoformat(),
        "do_not_rebuy": do_not_rebuy,
        "cannot_harvest_yet": cannot_harvest,
        "unreported_trades": unreported,
        "data_lag": [
            {"account_id": aid, "account_name": acct_name(aid),
             "trades_through": lt.isoformat() if lt else None,
             "positions_as_of": holdings_updated[aid].isoformat()}
            for aid, lt in sorted(lagging.items(), key=lambda kv: acct_name(kv[0]))
            if any(u["account_id"] == aid for u in unreported)
        ],
        "retirement_accounts": retirement,
        "year_end": year_end,
    }
