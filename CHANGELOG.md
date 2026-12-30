# Changelog

All notable changes to Tusk Ledger get logged here. The project follows
[Semantic Versioning](https://semver.org/) loosely — major bumps for
breaking schema/API changes, minor for new features, patch for bug fixes.

## [Unreleased]

### Added — approve the trading bot's orders from the phone
- **A Trading tab in the phone app**, with a badge while an order waits. It
  shows the orders waiting for you with the reason and the time left, the last
  week's orders, and what the bot holds. Tap a row for its details. Approve and
  Reject do what they do on the laptop. Phone app 0.7.1; needs a new build.
- **Off until you allow it.** Agent Trading on the laptop has a new card,
  "Approve from your phone". It shows a code for the phone to scan. The key in
  it never crosses the network, and every Approve or Reject is signed with it,
  so the pairing token alone can't place an order. Approve also asks for Face
  ID or the passcode.
- An order can be approved once, wherever you tap. If the phone loses the
  laptop's answer it looks the order up and never sends the approval twice.
- A phone alert when an order is waiting. iOS decides when a closed app may
  check, so it can come late; the laptop's own notification is unchanged.
- **Alert my iPhone when an order waits** (same card, off until you turn it
  on): when an automatic run queues an order, the Mac adds a reminder due a
  minute later to a "Tusk Ledger" list, and iCloud brings it to the phone. It
  works with the app closed and names no stock or amount.

### Fixed — the app stopped answering for minutes after a restart
- With an Agent Trading page open, a backend restart waited for that page's
  live activity feed to end, up to 10 minutes, and nothing answered until it
  did. The feed now ends as soon as a stop is asked for. Requests already in
  progress, such as an order being placed, still finish first.

### Changed — a new buy gets its stop price when it fills
- The rotation stop-loss used to give a newly bought name its stop price at the
  next cycle. It now gets one as soon as the fill is read back, measured from
  what was paid. Existing stop prices are not touched.
- The approval box and two notes on Agent Trading said nothing is placed from
  that screen. Approve does send the order to the broker when the bot is
  connected and armed, and the page now says so.

### Fixed — two display mistakes on Agent Trading
- The Positions table and summary cards priced a holding at the price in the
  bot's own log, which for a holding it hadn't traded since was the purchase
  price, so the loss read too small. They now use current prices from the
  Robinhood read when connected, and say so when they can't.
- "Last run" showed "Invalid Date".

### Added — agent trading can run by itself, after checking it is safe to
- **Automatic runs** (off until you set `AGENT_TRADING_AUTORUN=true`). The
  app runs a cycle each market morning at 10:00 Eastern, and checks every 30
  minutes during market hours whether a holding fell to its stop or a research
  rating changed, running a cycle when one did.
- **Checks first.** A run goes ahead only if the market is open, Robinhood is
  connected, the bot isn't paused and the account read is clean. Otherwise it
  skips and records why. Overdue research and old prices are reported but
  don't stop a run: they already hold back new buys, and they must not hold
  back a stop-loss.
- **It never places an order.** A run can only queue orders; each one still
  needs your Approve. You get a desktop notification when one is waiting.
- A card on Agent Trading shows the schedule, each check and the last run.
- Market holidays for 2027 added.

### Added — a stop-loss for the rotation strategy
- **Rotation now proposes selling a holding that falls 8% below its reference
  price.** The other strategies already had a stop; rotation had none. A
  position the bot buys from now on is measured from what it paid. Anything
  already held when the rule first runs is measured from that day's price (or
  its cost, if lower), so switching the rule on never proposes a sale by
  itself. The reference stays put once set. A stop is a proposal like any
  other: nothing sells until you approve it. Each holding's stop price shows
  on the Rotation ranking. Set `AGENT_TRADING_ROTATION_STOP_PCT` to change the
  percentage, or to 0 to turn it off.

### Fixed — agent trading: a failed account read can no longer halt the bot
A review of the whole agent trading system, after a halt that turned out to be
false: a job that could not reach Robinhood passed along "$0 and no
positions", and the drawdown breaker took it for a total loss.
- **A read that fails is an error, never an empty account.** An error from
  Robinhood, or a reply with no balance or no positions list in it, now stops
  the cycle with the reason. Before, it parsed as $0 and no holdings.
- **A read the bot can't trust decides nothing.** If the account comes back
  empty when it wasn't, if a held stock has no live price, if the total is far
  from the one Robinhood reports, or if every position in the bot's own log is
  missing from a read that would trip the breaker, no cycle runs: no orders,
  no change to the high-water mark, no halt, and the approval queue is left
  alone. Run cycle says what was wrong. A real drop still trips the breaker.
- **A practice cycle no longer touches the real account's high-water mark.**
  Run cycle while disconnected sizes against a pretend sleeve; its value was
  being saved as the real peak, so the real account then looked like it had
  fallen from it.
- **A cycle no longer undoes a Pause or a re-arm clicked while it ran.** It
  saved back the whole state it had loaded; it now writes only what it worked
  out.
- **The page header and the control panel agree on "halted".** The header read
  it from the last logged cycle, which could be months old.
- **Selling a position sells all of it.** A full exit was sized in dollars and
  converted back to shares, which could land a hair over the holding (blocked
  as a short sale) or under it (a sliver left behind). And with limit orders,
  which are whole-share only, 2.7 shares became a 2-share order with the 0.7
  stranded for good. A sell now uses the exact share count, and under limit
  orders the fraction goes out as its own small market order, shown as a
  second card to approve.
- **Wash-sale cautions now appear, and cover the agent's own account.** The
  check ran when choosing buys but never reached the gate, so a sell was never
  flagged; cautions the gate did raise were dropped before the approval card;
  and the lookup could not see trades in the agent's account, the one account
  it trades in. All three fixed. A caution is a note on the card, not a block.
- **A timed-out order is no longer matched to an old one.** After a timeout
  the bot looks for the order at Robinhood before allowing a retry. It
  compared against the whole order history, so any earlier fill of the same
  stock counted as "it went through". Only orders from the last 15 minutes
  count now; otherwise the order is parked as unknown.
- **Stocks the agent holds count as held when you drop a name from research.**
  The check looked only at linked accounts, and the agent's account isn't one,
  so dropping a name it holds skipped the "you hold this" confirmation.
- **An empty research list stops the cycle** instead of proposing to sell
  every holding as "not in the list".

### Fixed — what a test of the whole app turned up
- **Unrealized gain no longer counts holdings with no recorded cost.** A fund
  with no cost basis on file (most retirement-plan funds) had its whole value
  counted as gain, on Investments, the Dashboard's Portfolio tile and in Ask
  Tusk. The gain now covers only holdings with a known cost, and each place
  says how much of the portfolio that is.
- **One payoff date for a loan, everywhere.** Ask Tusk and the Net Worth debt
  table amortized a mortgage with its whole monthly payment, escrow included,
  and gave manual loans no interest, so they showed a payoff years earlier
  than the Loans page and What If. They now use the Loans page's terms.
- **"When will I be debt free?" answers for every loan**, with the date the
  Loans page gives, instead of for the largest loan only. "When is the
  mortgage paid off" no longer gets a payday answer.
- **What If leaves a one-off bonus out of normal monthly pay.** A deposit more
  than three times the usual one is left out of the average, and the page
  says how much it left out. Type a figure to count it.
- **Savings rate and stale-account answers were always withheld.** The number
  check read "457" in "457 plan", or in an account's name, as an invented
  figure. Bare numbers that appear in the data's own names and notes may now
  be repeated as written, never as an amount or a percentage.
- **A garbled amount ("$1,0234.56") is refused** by the number check even when
  its pieces match other figures.
- **"Groceries besides Costco" keeps the category.** It used to answer with
  all spending less Costco.
- **Fewer false alarms in Monthly Review, Weekly Digest and Insights.** Two
  spellings of one merchant ("US" and "U.S.") are the same merchant, so the
  second is not a first-time merchant. "Larger than usual" also needs the
  charge to top nearly everything paid there before, which stops ordinary
  orders at stores with a wide range from being flagged.
- Demo data seeded before the Tax Estimate page existed gets its sample W-2
  figures at the next start, instead of asking a visitor for wages.
- Tax Estimate's table says "Federal: even" when nothing is owed either way,
  like the headline above it.

### Fixed — AI answers that didn't answer the question asked
The figures below are from the fictional test household.
- **"Besides", "excluding", "other than", "not counting" are understood.**
  "How much did I spend besides groceries this month" used to answer with the
  grocery total. Ask Tusk now subtracts what you named and shows both figures;
  where it can't do the subtraction (net worth, biggest purchase) it says so.
  The phone app's offline parser refuses these instead of answering wrongly.
- **"Did I pay the electric bill" no longer says "Yes" about the mortgage.**
  A "Yes" now needs the payee you named. A bill named by kind ("electric",
  "internet") lists what was paid in that category instead.
- **Two things asked about are both answered.** "At Grocer Mart and Mega Mart"
  and "on groceries and dining" used to answer for the first one only.
- **More time ranges are read**: "the last two weeks", "the last 6 months",
  "a week ago", "two months ago". These used to fall back to 30 days (the
  laptop) or this month (the phone) without saying so. A phone question with
  a time it can't read now goes to the laptop instead.
- **Refunds come off spending in every AI answer**, as they already did on
  the Dashboard and in the Weekly Digest: Ask Tusk totals, the Ask panel's
  spending answers and the Dashboard's AI summary. Answers say "after $45 in
  refunds" when there were any.
- "Has my spending gone up" compares months instead of listing odd charges.
- Phone: a store name it can't read ("at Home") no longer returns the whole
  month's total; "A&W" and "Total Wine" are read as stores; "how many
  purchases did I make at Costco" is no longer an income question; net worth
  and total debt say "not synced yet" instead of "$0" on an empty phone.

### Added — Ask Tusk knows the planning pages
- **Tax Estimate**: "how much tax will I owe", "am I getting a refund",
  "what's my tax bracket". Uses the wages and withholding saved on the page,
  and asks for them when they aren't there.
- **What If**: "what if I paid an extra $200 a month on my loans", "what if I
  spent $300 less a month", "what if I invested $500 more a month". Runs the
  page's simulation with that one change.
- **Monthly Review**: "how was last month", "anything to review for August".

### Changed — every AI-written sentence is checked before it is shown
- **One number check, used everywhere** (`services/grounding.py`). The old
  check ignored the sign, let anything under 100 or within 1% through, and
  ran on two of the seven places the local model writes text. The new one
  matches each figure at the precision shown, and for a rephrase also rejects
  a dropped figure, a flipped direction (up/down, more/less) or a yes turned
  into a no. It now covers the spoken briefing, the Ask panel and the
  Dashboard's AI summary as well.
- **Text is checked first, then shown.** The Ask panel and the Dashboard
  summary used to stream the model's words as they were generated, and the
  summary was then cached for the day. They now show only text that passed,
  and nothing unverified is cached.
- **Ollama not running is no longer an error.** The Ask panel and the
  Dashboard summary used to fail with a 503. They now show the same figures
  in fixed wording, labelled "computed locally".
- The briefing no longer states a net-worth change when the history is too
  short for it (the guard read a field nothing ever set).


### Added — Tax Estimate: what you'll owe or get back in April
- **A whole-year federal and state estimate on a new Tax Estimate page.** It
  joins the year's realized gains from Trading Tax, business profit, and the
  interest and dividends the app can see with your wages and withholding, and
  shows the balance at filing line by line. Tax years 2025 and 2026.
- **You type in wages and withholding**, from each W-2 or your last pay stub.
  A bank feed only shows take-home pay. Any figure the app filled in can be
  typed over, and each year keeps its own answers on the laptop.
- **An underpayment-penalty check**, against 90% of this year's tax or last
  year's tax (110% over $150,000 of income).
- **"What would a move change?"** Try a sale, a 401(k) or HSA contribution or
  an estimated payment and see the tax change before you do it.
- It is an estimate, not a return: no AMT, one flat state rate, and the page
  lists what else it leaves out.

### Added — What If: one change followed through loans, goals, cash and net worth
- **A new What If page runs the household on one timeline.** Pay extra on
  loans, change spending or pay, invest more, or add a one-time purchase or
  windfall, and see the debt-free date, each goal's date, the lowest cash
  balance and net worth years out, beside how things stand today.
- **It starts from your accounts**: today's balances, each loan's rate and
  payment, and a year's average pay and spending. Every assumption can be
  typed over. Money left over stays in cash unless you choose to invest it.

### Added — Monthly Review: close out the month on one page
- **Everything in a month worth a second look, in one list**: charges with no
  category, possible double charges, charges twice a merchant's usual, bills
  that went up, first-time merchants and budget lines that ran over.
- **Fix it or tick it off.** Pick a category in place, or mark an item fine.
  When the list is clear, mark the month reviewed. Ticks and sign-offs are
  saved on the laptop.
- **How the month went**: income, spending, what was left and the change in
  net worth, against last month and your six-month average.

### Added — the phone app works away from home
- **Sync and Ask work anywhere through Tailscale.** With Tailscale on the
  laptop and the phone, the app learns the laptop's Tailscale address on its
  next sync and uses it whenever it answers. No new pairing. The laptop has to
  be awake with Tusk Ledger running.
- **The phone checks who it is talking to before it sends its token.** On
  another Wi-Fi it used to try the laptop's home address, token included, even
  if that address belonged to someone else's device there.

### Added — the phone app without the laptop
- **Ask answers at once when the laptop can't be reached**, instead of waiting
  up to 6 seconds for it each time. It can now also answer from the phone about
  loan payoff dates, goals, the retirement plan and investments.
- **"Resync from scratch" and demo mode no longer erase the phone's copy when
  the laptop is out of reach.** A resync replaces the copy once the new one
  arrives, and one that breaks off starts over instead of leaving gaps.
- **Old estimates say so.** Safe to spend shows its age, and stops at the payday
  it was made for. "This week" becomes "Week in review" once the week is over.

### Changed — demo data has a two-year history that adds up
- **Demo data runs from two years ago to today.** Balances, transactions, card
  payments, holdings, trades and daily net worth come from one simulation, so
  they agree with each other. The names, prices and amounts are made up.
- **Refreshing dates the data to the current day**, not the day the backend
  started. The app also rebuilds the demo at startup when its data is more than
  a week old.
- **AI Insights and Ask describe the demo's own numbers** instead of using
  prewritten text that didn't match the page.
- **Demo mode no longer shows the real trading agent or saved Ask feedback.**
  Agent Trading is hidden, its API refuses demo sessions, and settings that the
  browser stores are kept apart from the real ones.

### Fixed — net worth milestones
- **A milestone such as $250k is marked once**, the first time it is reached.
  Hovering around the amount used to mark it every time.

### Fixed — linked mortgage payments and escrow entries in spending
- **A payment to a linked mortgage, auto or student loan counts as spending.**
  Once the loan account was linked, the payment paired with the loan's own copy
  of it and both were treated as a transfer. HELOC payments still are.
- **Money "in" on a loan account is no longer a refund or income.** An escrow
  tax payment there used to lower that month's spending.

### Fixed — Trading Tax per-symbol results and the agent account
- **"Realized" per symbol, and the top winners and losers, count a wash-sale
  loss once.** They left out the add-back, so a loss postponed several times
  was counted each time. The rows now add up to the headline net. The headline,
  the tax estimate and Form 8949 were already right.
- **"Wash disallowed" is gray once you've sold the replacement shares**, and
  orange only for what is still locked. A note explains both. Selling part of
  the replacement shares now releases that part.
- **The year-end changeover.** A December loss is now disallowed when you buy
  back in January; the earlier year's page and Form 8949 ignored that purchase.
  Losses still locked at New Year stay in the "Wash-sale locked" tile. Earlier
  years no longer list harvest candidates.
- **The trading agent's account is included**, from the trades this app placed
  there: gains, wash sales in either direction, Form 8949, the pre-flight and
  the wash-sale watch. Trades made there by hand aren't seen. If that account is
  also linked through Plaid, only the linked copy counts.

### Fixed — "what if I sell" and untagged retirement accounts
- **The Trading Tax pre-flight starts from the page's own figures.** It
  counted sales inside a 401(k), IRA or HSA and from earlier years. It now
  sells from the account you picked, still spots a replacement bought in any
  other account, and declines shares held in a retirement account.
- **Retirement recognises an account with no tax type set** when the bank's
  label says what it is (IRA, 401(k), Roth, HSA). It used to count as taxable,
  so the projection can change. Your own choice on the Accounts page still wins.
- **The phone widget** says "Amounts hidden" when Hide amounts is on, and asks
  to open the app when nothing has synced, instead of showing sample balances.
### Changed — iPhone app 0.4.0: Expo SDK 58
- **Moved from Expo SDK 54 to 58** (React Native 0.88, React 19.3), ready for
  iOS 27. No screens or features changed. It needs iOS 16.4 or later, a new build
  and Node 22.13 or later on the laptop.

### Fixed — iPhone app's lock screen branding
- **The lock, app-switcher cover, launch and pairing screens use the Tusk
  Ledger logo**, not an elephant emoji. The first three also use the icon's greens.

### Fixed — net worth and overpaid debts
- **An overpaid loan or card counts as a credit.** The Net Worth page, the
  Dashboard and the daily snapshot used to add the overpayment to what is
  owed. The Net Worth page now marks it "credit". Past days keep the figures
  they had, so the chart can step once.
- **Paying down debt no longer looks like a loss.** "Recent movement" on the
  Net Worth page, and Ask Tusk's answer about how net worth changed, added
  loan and card balances instead of subtracting them.

### Fixed — Ask Tusk's realized gains, and saved planning answers
- **Ask Tusk answers questions about realized gains, wash sales and loss
  carryover again**, with the Trading Tax page's own figures. It used to say
  it couldn't compute them, always.
- **A planning answer that can't be saved says so.** Retirement, Trading Tax
  and Loans used to keep quiet when a value was out of range. The page now
  names the box.
- **Those answers, and your pay-schedule corrections, are in the daily backup
  now**, beside the database's own copy, as `<name>-<date>.plan-inputs.json`
  and `<name>-<date>.pay-schedule.json`.

### Fixed — tax, loans and closed accounts
- **Trading Tax counts taxable accounts only.** Sales inside a 401(k), IRA or
  HSA no longer add to realized gains, the tax estimate, open positions or the
  Form 8949 export. The page says how many accounts it left out, and picking
  one shows its sales marked "not taxed". A purchase in an IRA still counts
  toward wash sales. An account with no tax type set is recognised from the
  bank's own label (IRA, 401(k), HSA…).
- **An overpaid loan is paid off, with a credit.** It used to show the
  overpayment as money owed.
- **Closed accounts** no longer count in the Investments total or in the cash
  the forecast and bill calendar start from.

### Added — your planning answers are saved on the laptop
- **The Retirement form, Trading Tax rates and Loans what-ifs** (typed rates
  and payments, extra payment, loans left out) are now saved by the app
  instead of only in one browser. Open each page once and the answers already
  in that browser move over. The phone's Retirement, Loans and Tax watch pages
  use them after the next sync. They are kept in `backend/var/plan_inputs/`
  (`PLAN_INPUTS_DIR` to move it), outside the database.
- **The phone's loan planner data** gained the current plan with $100, $250 or
  $500 more a month and a balance curve for every scenario. A loan that is
  never paid off no longer gets a made-up date.

### Added — iPhone app 0.3.0: four tabs, light theme, real charts, app lock, hidden amounts
- **Four tabs: Home, Spending, Wealth, Ask.** Each keeps its own place, with
  swipe-back inside it. Settings is the gear on Home.
- **Home** opens with net worth over 1 month, 3 months or a year, then a
  "Needs attention" list: bills due within three days, categories over
  budget, spending ahead of pace, accounts that stopped updating, unusual
  charges. Each row opens what it is about.
- **Spending** shows any month: the total against the month before and the
  3-month average, a category ring, budgets, six months of bars and top
  merchants. New **category** and **merchant** pages add a year of bars and
  every transaction; a merchant page points out charges that look recurring.
- **Wealth** has net worth, assets or liabilities over time, every account,
  investments and debt. New **holding** pages show one security across all
  the accounts that hold it.
- **Nine more pages from the laptop, under "More"** at the foot of Spending
  and Wealth. All are read-only and open offline from the last sync.
  - **Recurring**: what your bills and subscriptions cost a month, what is due
    in the next seven days, price changes, and what looks stopped.
  - **Cash flow**: your projected balance for 60 days with its lowest point,
    and a month calendar of what happened and what is expected.
  - **Paychecks**: the next payday, each earner's schedule, and a year of
    months with the extra-paycheck ones marked.
  - **Loans**: payoff dates and interest left, a page for each loan, and the
    current, avalanche and snowball plans with $100, $250 or $500 more a month.
  - **Goals**: progress, pace, and what it takes to arrive on time.
  - **Retirement**: the projection from your answers on the laptop's page, or
    an example from the standard starting assumptions, labelled as such.
  - **Performance**: portfolio value over time and unrealized gain by account.
  - **Tax watch**: realized gains, a tax estimate, and open
    wash-sale windows.
  - **Research**: the alerts from your active research file.
- **Bills know when they were paid.** Once the laptop has seen a payment for
  the current statement, Home marks the bill paid and stops warning about it,
  and so do alerts. With no payment on record, a past date now reads "due date
  passed", not "overdue".
- **Accounts** on Wealth have a small line showing their recent balance.
- **Transactions** has one Filters sheet (dates, type, amount, several
  accounts or categories), removable chips, and a count and net for
  everything that matches.
- **Light and dark themes.** The app follows iOS, or pick one under
  Settings → Appearance.
- **Charts you can touch.** Drag along the net-worth line to read any day's
  value and how it compares with now. Investments shows its allocation as a
  donut with a tappable legend, and the spending-pace card draws the month
  against your usual curve.
- **Speak a question in Ask.** Tap the microphone, talk, tap again; the words
  land in the box for you to check and send. The laptop does the listening
  (`VOICE_ENABLED` and `requirements-voice.txt`), and the button stays hidden
  if it can't. The recording is deleted right after.
- **Refreshes in the background** when iOS allows it and the laptop is in
  reach, so alerts don't wait for you to open the app.
- **New alert: spending above your usual pace**, at most once a month, by the
  same rule as Home.
- **App lock** (Settings → Privacy, off by default): Face ID or the phone's
  passcode, asked for right away or after 1, 5 or 15 minutes away. Syncing
  continues while locked, and unlocking returns to the same page.
- **The app switcher never shows figures.** A plain cover replaces the
  screen whenever the app isn't in front.
- **Hide amounts** (Settings → Privacy) shows •••• for dollar figures,
  percentages, share counts and prices on every screen, and VoiceOver says
  "Amount hidden". New notifications leave figures out too.
- **Haptics** on tab changes, filters, chart scrubbing, pull-to-refresh and
  unlock, with a switch to turn them off.
- Fixed: on a build without the notifications module, checking for it could
  crash the app instead of just turning alerts off.
- Fixed: closed accounts no longer count towards the phone's investment total
  or appear in the widget's cash accounts.
- Fixed: an account's "Updated … ago" was off by your time-zone offset.
- Fixed: a card or loan with nothing to pay no longer sends a bill alert.
- Backend: new read-only `GET /api/mobile/docs` (device token required) builds
  these pages from the same functions as the web pages. With an older laptop
  the "More" entries stay hidden.
- Needs a new EAS build (new native modules). Run `npm ci` in `mobile/` first;
  it also installs the new JavaScript dependency `@react-navigation/stack`.

### Security — Network trust, cross-site requests, dev-server exposure
- **"No login" now means "no login on this laptop".** With
  `LAN_SYNC_ENABLED=true` the API listens on the whole network, and
  `DEV_BYPASS_AUTH=true` was honored for every device on it. Other devices
  must now log in. `TRUST_LAN_CLIENTS=true` restores the old behavior. The
  iOS app is unaffected (it uses its own paired token).
- **The demo cookie is no longer a login.** Setting `fintrack_mode=demo` by
  hand skipped authentication, including on agent-trading routes, whose
  state is real in demo mode. Those routes now always need real auth.
- **First-run setup only works from the laptop**, so another device can't
  create the owner account first.
- **Cross-site and DNS-rebinding requests are refused**, so a website open in
  the browser can't drive the local API. A custom domain (e.g. a tunnel)
  must be listed in `ALLOWED_HOSTS`.
- **The web UI dev server listens on the laptop only.** Opt in for a phone
  browser with `TUSKLEDGER_WEB_LAN=true`. Vite is updated to 8.4.5
  (GHSA-p4f5-76q4-ffq7, remote code execution) and React Router to 7.18.8.
  Run `npm ci` in `frontend/` to pick these up.
- LAN origins removed from CORS; the UI can't be framed; production Plaid
  webhooks from outside always need a valid signature; the database and its
  backups are owner-readable only; more secret and runtime files are excluded
  from git and Docker builds.
- Fixed: the Plaid webhook endpoint rejected every JSON webhook with a 422
  before the handler ran; it now reads the raw body.
- Mobile and `tuskledger-mcp` lockfiles refreshed for dependency advisories.
- Fixed: daily database backups were deleted right after being written once
  14 hand-made copies (`…-pre-import-….db`) existed in `backups/`. Pruning now
  only touches files named `<db>-YYYY-MM-DD.db`.
- Expired, unclaimed phone pairing codes are cleared when a new one is made.
- CI now fails when backend or frontend tests fail; the backend suite no
  longer depends on `DEV_BYPASS_AUTH` being set in the environment.

### Added — Wash-sale watch on the Trading Tax page
- Forward-looking companion to the wash-sale audit: **Don't buy back**
  lists every loss sale from the last 30 days with the first date a
  repurchase (in any account, retirement included) no longer washes;
  **Can't harvest the loss yet** lists at-loss positions you bought more
  of in the last 30 days, with the date selling at a loss becomes clean.
- **Trades not reported yet.** Plaid often delivers a broker's positions
  days before its trade history. When an account's positions are fresh
  but its trades lag, positions that shrank or vanished are flagged as
  estimated sells (valued at the last known price, with an estimated gain
  or loss) and positions that grew as estimated buys, or as transfers
  when another account's shares moved in. Their windows are counted from
  today so the advice is never early. Retirement and manual accounts are
  skipped (they report contributions, not trades), as are crypto and cash.
- **Year-end note** in the last 45 days of the year: the last date to sell
  at a loss and still buy back before New Year, and a flag on any window
  that runs into January (a January rebuy moves the loss to next year).
- `wash_watch` on `GET /api/investments/trading-tax`
  (`services/trading_tax.build_wash_watch`, pure), taxpayer-wide
  regardless of the account filter.
- Fixed: Ask Tusk's budget answers read the real clock inside the shared
  chat bundles (`build_bundle` now takes `today`); the Recurring page
  collapses an ended employer's re-worded paycheck fragments too.

### Improved — Paychecks, round 2 (stress-tested against synthetic households)
- **Every-4-weeks pay** (13 checks a year) is its own schedule instead of
  being mistaken for monthly (12).
- **Bonuses no longer hide a paycheck.** A same-payer deposit far from the
  usual amount (bonus, commission, back pay) used to fail the consistency
  check and drop the whole stream. Up to 20% of deposits are now set aside
  as "other deposits from this payer" and shown on the earner card.
- **Two people paid through one payroll processor** (same bank memo) are
  split into two earners by check size when one combined schedule doesn't
  fit, and labelled apart until nicknamed.
- **Irregular payouts aren't paychecks.** Only deposits that fit a real pay
  calendar count as paychecks; the rest is listed as other income.
- **Pay-period months.** A "1st of the month" check that posts early on the
  last business day of the prior month now counts toward its own month, so
  neither month looks off.
- **Corrections apply everywhere.** The cash-flow forecast, bills calendar
  and Recurring page take paydays from the household pay model, so a
  corrected schedule, a hidden earner or a nickname shows up in all of them.
- **Stopped streams stop projecting.** A recurring item silent for two full
  cycles (a cancelled subscription, an old job, a re-worded bank memo) is no
  longer projected forward in the forecast.
- **Faster:** day-of-month fitting uses precomputed bitmasks and results are
  cached per holiday calendar (~8× faster; income endpoints under 100 ms on
  the demo data).
- **Fixed:** the Recurring page returned HTTP 500 for anyone with a "force
  subscription" rule (a grouping map lost in the detector consolidation).
- **Fixed:** Ask Tusk retrievers read the pinned clock everywhere (bills,
  budgets, goals, HSA, trading tax, day-of-week), so answers and tests no
  longer drift with the real date. The backend suite is fully green again
  (four date-dependent failures resolved, including a snapshot fixture that
  collided late in the month).

### Added — Paychecks: real pay schedules across the whole app
- **Split direct deposits count as one paycheck.** The recurring detector
  now adds up same-day inflows from one payer before checking amount
  consistency. A paycheck split between checking and savings, or with a
  small same-day side deposit, used to fail the tolerance check, so the
  paycheck vanished from Safe-to-spend, the forecast and the calendar.
- **Semi-monthly is its own schedule.** `services/pay_calendar.py` fits
  weekly, bi-weekly, semi-monthly (two days of the month, "last day"
  supported) and monthly calendars to deposit dates. Paydays on weekends and
  US bank holidays move to the previous business day. Semi-monthly pay was
  being filed as bi-weekly (26/yr instead of 24, about 8% too much income)
  and projected as "last + 15 days", which drifted off the real paydays.
- **Household income model** (`services/pay_schedule.py`,
  `GET /api/income/schedule`). One earner per payer. Each shows per-check
  take-home, a monthly average (checks per year ÷ 12) and a **baseline**,
  the income every month is guaranteed to bring (budget on this). Also:
  late / ended status, raise or cut detection, and a 25-month paycheck grid
  that flags extra-paycheck months (the third bi-weekly check twice a year,
  including a Jan 1 payday that posts Dec 31). Nickname, schedule, amount
  and hide corrections go through `PUT/DELETE /api/income/earners/{key}`,
  stored as JSON beside the database (per DB file, so demo edits never touch
  real data; no migration).
- **New Paychecks page**, plus an Income plan card on Budgets (baseline vs
  budget, extra-paycheck month callouts), a paycheck count on the Spending &
  Income card, whose check is next on the Safe-to-spend tile, and a
  `pay_schedule` Ask Tusk intent ("when is our next 3-paycheck month?").
  Safe-to-spend, the cash-flow forecast, the bills calendar and the
  Recurring page all project income from the fitted calendars.
- **Fixed: young ledgers made everything "seasonal".** Seasonality required
  only 3-10 distinct active months, so every stream in a ledger under 11
  months old qualified. Those streams got dropped from later forecast months
  and had their monthly rate cut by months/12. It now also requires a real
  off-season gap in the cadence.
- **Nothing household-specific is built in.** Schedules, paydays, amounts
  and the weekend/holiday rule (paid the business day before, after, or the
  same day) are all learned from deposit history and editable per earner.
  The bank-holiday calendar is a setting: `PAY_HOLIDAY_CALENDAR=us|none`,
  plus `PAY_EXTRA_HOLIDAYS` for local holidays (see `.env.example`). Test
  fixtures are generated from generic schedules.
- Demo data: Alex is now paid every other Friday (split deposit) and the
  partner on the 15th & last day, so both rhythms show up in demo mode.

### Fixed — Same-named accounts get distinct filter pills on Transactions
- Two accounts with the same display name (say, a "Checking" at two banks)
  rendered identical account-filter pills; the mask only lived in the hover
  tooltip. The pill now appends the last-4 mask, but only when the label
  collides, so the common case stays as compact as before.

### Security — Read-only gate no longer trusts the Host header
- `read_only_gate` decided whether to 403 a mutation by testing
  `request.url.path` against the mutation allowlist. `request.url` is
  reconstructed from the client-supplied `Host` header, so a `Host`
  containing a slash pushed an allowlisted prefix onto the front of
  `.path` while the router still dispatched from `scope["path"]` — the
  gate waved the request through to the mutating endpoint. Confirmed
  against the test client: a `DEMO_LOCKED` instance returned 403 for a
  plain request and routed the same request when the header was crafted.
  Now reads `request.scope["path"]`, the value routing actually used.
  Regression test in `test_http_security.py`. This is the CVE-2026-48710
  class of bug; the fix is independent of the pending Starlette upgrade.

### Fixed — Ask Tusk: "non recurring" and "largest … last month" (pass 13)
- First fix to come out of the phone review log. "What was my largest
  non recurring charge last month" was routed to subscriptions on both
  brains: the negation was missed and the period was ignored. Now
  "non-recurring / one-off / one-time" questions rank individual purchases
  with recurring merchants excluded, and a superlative subscription
  question with a window ("largest subscription charge last month")
  reports the biggest charge that actually posted in that window, with its
  date and usual rate. Without a window, "most expensive subscription"
  still gives the monthly rate. Laptop: `assistant_retrieval`; phone:
  `ask/intent.ts`, `ask/local.ts`. Corpus tests extended on both.

### Added — Flagged-answer capture on both apps (pass 12)
- One review log for Ask Tusk across the laptop and the phone. The web
  panel's existing 👍/👎 now records the answer's provenance; the phone's
  Ask tab gains 👍/👎 under every reply (👎 offers an optional one-line
  note), queued in the mirror while offline and flushed to
  `POST /api/mobile/ask/feedback` after each sync. Both land in
  `var/assistant_feedback/events.jsonl` tagged `device` (laptop | phone)
  and `origin` (which brain answered), and a 👎 still opens the existing
  diagnose-and-correct flow.
- `GET /api/assistant/feedback/review?days=90&rating=down&format=json|md`
  — every flag in the window joined with what happened to it since
  (open / approved → intent / rejected), as JSON or a paste-ready Markdown
  document. Linked from the web Ask panel; Settings on the phone shows
  sent / waiting counts and a "Send now".

### Improved — Ask Tusk answers the everyday questions (pass 11)
- Laptop brain (`assistant_retrieval`): new intents for greetings/help,
  "how am I doing" briefings, advice questions (declined with facts),
  "can I afford $X" (safe-to-spend), "when is my next paycheck",
  "did I pay the mortgage", and "anything unusual / more expensive".
  Router fixes: "top 3 expenses" → individual purchases (loan payments
  excluded), "where does my money go" → categories with shares, "how much on
  coffee" → the store when the word is a merchant, "last time at X" → the
  single most recent charge, "how often at X" → visit rate, "when is the
  mortgage due" → the bill not the payoff year, "what do I owe on the card"
  → that balance, "why is my spending up" → month-vs-month with category
  drivers, "$X a month on utilities" → per-category monthly average,
  "what did I buy yesterday" → the list, "since July" / "in August" /
  "this weekend" / "last 14 days" windows.
- Answer quality: bills are listed by name, date and minimum; net-worth
  change honours the named window; month comparisons use the same days of
  last month; duplicates mean same place, same amount, within days (not a
  daily coffee habit); subscriptions exclude mortgage/loan payments and
  grocery/fuel cadences; accounts overview names the accounts; dates read
  as "Sep 1" / "January 2045"; "in this month" grammar fixed; unknown
  merchants are named back ("I don't see any charges from Costco").
- Regression net: `backend/tests/test_ask_common_questions.py` — 89 everyday
  phrasings pinned to their retriever plus 30 content checks, on fictional
  data with the model off.
- Phone offline parser rewritten with ordered rules and 22 intents; it now
  also answers affordability, payday, anomalies and a briefing from the
  cached insights, cross-falls between store and category ("on Amazon",
  "at restaurants"), understands "food" as groceries + dining, and returns
  "needs the laptop" instead of a confident wrong total. The Ask tab falls
  back to the phone when the laptop finds nothing grounded.

### Added — Mobile wave 2: Ask Tusk on the phone (pass 10)
- New **Ask** tab in the iOS app: a chat with the laptop's grounded
  assistant over the same device-token auth as sync (`POST /api/mobile/ask`,
  `GET /api/mobile/briefing`; manifest `schema_version` 6). Same brain as
  the laptop's Ask panel — retrieve-then-narrate, every figure grounded —
  with a trimmed payload and a provenance line under each answer.
- Offline fallback: when the laptop is unreachable, a small on-device
  intent parser (`mobile/src/ask/intent.ts`) answers the store-aisle
  questions from the SQLite mirror — spend by period / category / merchant,
  income, balances, net worth, upcoming bills, budget status, biggest
  purchases — and labels the answer "answered on this phone". Anything
  else says it needs the laptop. Read-only, insight-only, session-only
  history.
- Opens with the assistant's proactive briefing when the laptop is
  reachable. Pure-function tests for the parser (`scripts/test-ask-intent.mjs`).

### Added — Mobile wave 1: intelligence on the phone (pass 9)
- New `GET /api/mobile/insights` (manifest `schema_version` 5) returns the
  laptop-computed safe-to-spend estimate and weekly digest to the phone —
  a pass-through of the same service functions the Dashboard uses, fetched
  once per sync cycle and cached in the phone's SQLite `meta` table so it
  renders offline. Older backends 404 and the phone hides the cards.
- Phone Dashboard gains a **Safe to spend** card (placed below Budgets — a
  paycheck-cycle number, deliberately not the headline) with a
  **"Can I afford this?"** field: type an amount, get yes / tight / no from
  the cached breakdown with no network round-trip, plus a collapsible
  "how this was calculated" section carrying the laptop's own caveats.
- Phone Dashboard gains a **This week** digest card: spend vs last week,
  income, unusually large charges, possible price hikes, first-time
  merchants, bills due in the next two weeks, budget pace, net-worth delta.
- Opt-in **Alerts** (Settings → Alerts): local notifications decided on
  the phone after each sync — bill due tomorrow/today/overdue, budget line
  past 80% or 100%, unusually large charge, possible price hike, and the
  Sunday "week in review is ready". A persisted fired-key ledger fires each
  event once; at most four per sync; nothing leaves the phone (no APNs).
- Home-screen widget shows safe-to-spend as a footnote line (all sizes) once
  insights have synced; total cash and net MTD stay the headline. The
  snapshot field is optional so older snapshots still decode.
- Web Dashboard: the Safe-to-spend tile moves from first to last in the
  default order (tile-order key v13, resets saved orders once).
- Pure-function tests in plain Node for the affordability verdict and the
  alert rules (`mobile/scripts/test-afford.mjs`, `test-alerts.mjs`; `npm test`).
- iOS `buildNumber` 4. New dependency: `expo-notifications`.

### Fixed — Pass 8 correctness and reliability
- Safe-to-spend covers month/year boundaries, rejects stale income patterns,
  nets budget refunds, and offsets confidently identified bill overlap without
  reducing credit-card statement reserves or allowing negative usual spending.
- Weekly Digest keeps the latest date request, opens the notified week, and
  shows actual snapshot dates and current-record projection limitations.
- Repair active test invocation, stale expectations, and date-sensitive fixtures;
  all 845 active backend tests and 263 frontend tests pass. Parked tests remain
  excluded; retirement and tax calculation behavior is unchanged.

### Added — Safe to spend and weekly digest (pass 7)
- Dashboard starts with a safe-to-spend estimate, with checking cash,
  upcoming bills, usual spending, and excluded savings in its breakdown.
  The tile-order key advances to v12, resetting saved tile order once.
- Weekly Digest at `/digest` summarizes spending and income changes,
  notable activity, upcoming bills, budget pace, and net-worth changes.
  Browser notifications deliver the most recent Sunday digest once per
  week when permission is already granted, including later-week visits.
- Harden date validation, same-day payday bill boundaries, exact normalized
  bill/account-alias matching, and the inclusive 90-day spending window.
- Explain estimate limitations: income patterns do not confirm future
  paychecks, bills can overlap with usual spending, and charge increases
  are possible price hikes rather than confirmed price changes.

### Changed — Mobile mirror (improve-loop pass 6)
- The phone nets refunds the same way the laptop does: `/api/mobile/sync`
  sends `is_refund`, the mirror schema is bumped to 6 (one-time re-pull),
  and income / spending / category / budget sums match the web app again.
  Transactions list marks refunds.
- Mobile schema bumps now drop and re-create the mirror tables (the old
  row-delete kept stale table shapes; adding a column crashed sync with
  "has no column named …"), and missing columns are patched in place on
  launch.

### Added — Money that moved, not money you spent (improve-loop pass 5)
- **Refunds net against spending.** A return, statement credit or
  cash-back offer is no longer counted as income: it reduces the
  category it came from (`is_refund`, derived automatically; ↩ Refund
  pill). Migration 0021 backfills. `/transactions/totals` reports
  `refunds` separately.
- **Transfer rules.** Mark any outflow as a transfer with one click
  (table or drawer) and choose **Always a transfer** for that payee —
  the detector honours your rules alongside its built-in ones, fixing
  history now and every future sync. New **Unpaired transfer-outs**
  filter on Transactions. API: `/analytics/transfer-rules`.
- **Keyboard review on Transactions** is discoverable: on-screen hint,
  `?` legend, `c` for category, `t` to toggle transfer, highlighted row
  scrolls into view.
- **Background-job smoke test** (`test_background_jobs.py`): every
  scheduled job the app promises is asserted to be registered.

### Fixed
- Business cards, Insights rows and Investments allocation segments are
  reachable by keyboard; the Transactions merchant link is a real
  button; icon-only close buttons are labelled.
- Restored the Budgets "Unbudgeted" section and the Transactions
  suggestion/undo wiring, which an earlier working-tree write had
  overwritten.

### Changed — Every page paints instantly (improve-loop pass 4)
- Loading, empty and failed are now three visibly different states.
  Skeleton placeholders replace bare "Loading…" text on NetWorth,
  Cash Flow, Goals, Categories, Insights, Loans, Tax Prep Pack and the
  Spending & Income recurring card; Transactions shows skeleton rows
  until the first response and a Retry notice when the fetch fails
  (it used to swallow errors and show "No transactions found").
- Fixed three false empty states that flashed during the first fetch:
  Transactions, Budgets ("No budget set" on months that had one) and
  Business ("No businesses yet").
- Cash Flow Forecast tile and the Cash Flow page's cumulative chart now
  fit their Y axis to the data (`lib/chartScale`), like Net Worth.

### Added — Fixes that stick (improve-loop pass 3)
- **Recategorize once.** After changing a transaction's category (table
  or drill-down drawer) the app checks ALL history for that merchant —
  not just the rows on screen — and offers **Apply to N past** (with an
  8-second Undo) or **Always**, which saves a category rule that applies
  retroactively and on every future sync. New
  `GET /analytics/rules/preview` backs the count.
- **Undo for bulk edits.** Bulk recategorize and bulk transfer-toggle on
  the Transactions page post an undo toast that restores every row's
  prior state.

### Changed
- `PATCH /transactions/{id}` treats `custom_category: ""` as "clear the
  override" (null still means unchanged), so an undo can put a row back
  to the bank's category.

### Added — Numbers that reconcile (improve-loop pass 2)
- **One category taxonomy at every import path.** `canonical_category()` +
  an alias table fold importer spellings ("Food & Drink", "Utilities",
  "Healthcare", "Other", Plaid's `LOAN_DISBURSEMENTS`) onto the standard
  list; migration 0020 backfills existing rows (both `category` and
  importer-written `custom_category`; user overrides untouched).
- **Unbudgeted spending section on the Budgets page** — every category
  with spend but no line, its share of the month, and a one-click
  **Set budget** (spend rounded up to the next $25, auto-saved). Rows on
  the page now add up to Total spent.
- **Income Sources roll up by payer** instead of one row per paycheck:
  the card keys on the merchant normalizer, which now collapses the
  doubled payer in ACH descriptors, multi-word `TYPE:` values and masked
  IDs.

### Fixed
- A transaction flagged as a transfer whose bank category is "Income"
  (CC autopay credits, account-to-account deposits) is relabelled
  "Transfer" at flag time and backfilled, so it no longer appears in the
  Income category list or drill-down.

### Added — Budgets that keep working without you (improve-loop pass 1)
- **Budgets carry forward automatically.** A new month with no budget is
  cloned from the latest prior month — at startup, daily, and on first
  load of the current month — so spending-summary, alerts, Ask Tusk and
  the phone never see an empty month. The Budgets page labels the copy
  ("Carried forward from August — edit any line or Save to make it this
  month's own") until you save it. Migration 0019 adds
  `budgets.inherited_from_budget_id` and a unique `(month, year)` index.
- **Financial Pulse "budget adherence" is now measured**, not a constant:
  pace-aware (limit × fraction of month elapsed, first week floored),
  limit-weighted, Business line excluded. When no budget exists the
  component drops out and the other three re-weight.
- **Net Worth chart Y axis fits the data** (`lib/chartScale.js`) instead of
  starting at zero, so a month's movement fills the plot; a caption
  discloses the non-zero baseline.
- `IMPROVE_LOOP.md` / `IMPROVE_LOG.md` — a re-runnable "best in class"
  improvement loop with a 10-dimension scorecard, sibling to
  `AUDIT_LOOP.md`.

### Fixed
- **Budget alerts never fired.** The monitor read field names the budgets
  API doesn't return (`amount_limit` / `amount_spent`) across every month
  ever saved. It now evaluates the current month's spending-summary rows
  through a pure, tested `evaluateBudgetAlerts()`.
- **Transaction drawer summary counted transfers.** A CC autopay credit
  that Plaid labels "Income" inflated Count and hijacked Largest in the
  Income drill-down while the pie slice was already clean; the summary
  now skips transfers and says how many it skipped.
- `tests/test_financial_pulse.py` asserted a response shape the endpoint
  never had; two tests could not pass.

### Added — Long-term-hold research layer (new "Research" tab)
- **PII-free research store** under `research/` (`<domain>.research.json` +
  `research.schema.json`, JSON Schema 2020-12). Seeded with the
  60-entity critical-minerals universe (45 equities + 15 funds). No
  balances live in the file — git-committable by design. Configurable via
  `RESEARCH_DIR` (defaults to the repo-level `research/` dir).
- **Backend** `app/services/research_store.py` (validated + atomic writes,
  SemVer version guard, append-only history) and `research_join.py`
  (tolerant ticker/alias/`plaid_security_id` join onto live holdings,
  derived alerts, coarse-period catalyst date parsing).
- **API** `app/routers/research.py` (`/api/research/*`): universe,
  positions (holdings × research cockpit), alerts, per-ticker dossier,
  meta, history, plus schema-validated `POST`/`PATCH` writes that the
  read-only middleware blocks on the demo + read-only devices.
- **Frontend** `pages/Research.jsx` — split view: held-positions cockpit
  (thesis, next catalyst with overdue flag, invalidation triggers,
  stale badge) over the sortable/filterable full universe, with an
  entity detail drawer. New `Research` nav item + route.
- **Research drawer visuals**: a thesis-drift chart (conviction/upside over
  time from snapshot history), a forward catalyst timeline (overdue flagged),
  and a **current-price-vs-analyst-target-range** bullet bar with an
  **oversold/vs-target indicator** ("Oversold vs targets" at/below the
  analyst low → "Above all targets", plus % to high) — sourced, dated,
  equities-only, labeled "not investment advice" (no Claude-asserted price
  forecast). New `price_targets` schema field populated for **all 45
  equities** (34 cited analyst ranges, 11 honestly marked no-coverage; ETFs
  excluded), a sortable "Vs target" universe column, a `current_price` (live
  holding price preferred, else parsed from the research snapshot), and a
  `POST /snapshot` heartbeat endpoint that feeds the trend chart daily. The
  daily job refreshes targets going forward.
- **Real price chart (market data)**: `services/market_data.py` —
  `GET /research/{domain}/prices/{ticker}` fetches monthly closes on demand
  (cached 12h in `research/*.prices.json`, demo-safe, degrades to
  "unavailable"; `?debug=true` reports the exact fetch result), and
  `POST /research/{domain}/refresh-prices` bulk-warms the cache + writes the
  latest close into each `fundamentals.price` so the universe/cards converge
  on real prices. The drawer's Price chart plots real monthly closes vs the
  analyst target band and uses the live close as the authoritative current
  price. Provider: **Twelve Data** when `MARKETDATA_API_KEY` is set (free
  tier), else best-effort keyless **Yahoo** fallback — keyless Stooq/Yahoo are
  now bot-walled for server requests, so the key path is the reliable one.
  Daily job refreshes prices each run; `research/*.prices.json` gitignored.
- **Signals tab (Quiver Quantitative public-purchase data)**: new `Signals`
  tab + `services/quiver.py` + `/api/signals/*`. Pulls public-purchase
  activity per ticker — federal **government contracts** (USASpending),
  **congressional** trades, **insider** Form-4 trades, and **lobbying** —
  and distills each into a directional **"Heating up / Steady / Cooling"**
  signal from 90-day-vs-prior windows (is the buying *accelerating*?).
  Universe-wide momentum table ranked by signal, expandable per name, plus a
  **"Public activity" overlay in the Research drawer**. Keyed via
  `QUIVER_API_KEY`. **Tier-aware by probing** what the key unlocks (200 vs
  403) rather than hardcoding Quiver's tiers — a free key surfaces a subset
  (basic congressional data), a paid plan unlocks the rest, and the UI shows
  which datasets are unlocked vs "upgrade to unlock" (tab header + 🔒 chips in
  the Research overlay). No key → connect-Quiver state. Tolerant field parsing (finalize via the
  `?debug` endpoint against a real key); cache `research/*.signals.json`
  gitignored; the daily job best-effort-warms it. `tests/test_quiver.py` (8).
- **Rotation watch (new tab + local-AI synthesis)**: `services/rotation.py` +
  `/api/rotation/*` roll every signal up to the *sector* level into one 0-100
  **rotation temperature** (Early → Stirring → Rotating → Hot) from four
  transparent components — public-money flow (Quiver), valuation re-rating
  (oversold-vs-target counts), score momentum (snapshot history), and catalyst
  cadence. A daily snapshot accrues the rotation curve; the **Dashboard's
  Ollama integration is reused** to write a forward-looking read (numbers
  computed in Python, model only narrates — graceful template fallback when
  `LLM_ENABLED` is off). New Rotation tab (gauge + component cards + curve +
  AI synthesis). The daily job records the snapshot + a "Rotation" briefing
  line (early-inflection read). `research/*.rotation.jsonl` gitignored.
  `tests/test_rotation.py` (3).
- **Price & volume momentum**: `market_data.compute_momentum()` now derives a
  0-100 momentum score per name from the monthly series — where price sits in
  its ~52-week range, the 3-month return, and whether volume is rising. Surfaced
  under the Research drawer price chart ("Momentum NN/100 · +X% off 52w low ·
  3mo +Y% · volume up") and blended into the Rotation momentum component. Volume
  is now captured from both Twelve Data and Yahoo rows.
- **Commodity / sector-ETF relative strength**: `market_data.relative_strength()`
  measures the critical-minerals proxy ETFs (URA/LIT/COPX/REMX) against the
  broad market (SPY) — the cleanest "is capital actually rotating into the
  sector" tell. The daily `refresh-prices` job now also warms SPY + the proxy
  ETFs. Rotation's momentum component shows the sector verdict (outperforming /
  inline / lagging) and feeds the rotation temperature; the AI synthesis can
  cite it.
- **Free SEC EDGAR signals (no key)**: `services/sec_edgar.py` +
  `/api/edgar/*` pull each name's recent SEC filings directly from EDGAR —
  insider Form-4 *filing activity* (count-based; fills the gap left by Quiver's
  tier-gated insider feed), 8-K material events, and S-1/424B capital-raise
  (dilution) filings. New **"SEC filings (free · no key)"** section on the
  Signals page (shown even without a Quiver key) and an SEC block in the
  Research drawer. Ticker→CIK map + filing cache gitignored; `SEC_USER_AGENT`
  configurable. `tests/test_edgar.py` (7).
- **Cross-plane tie-backs (one system, not three tabs)**: the Research alert
  engine now reads the flow (Quiver) + filing (SEC EDGAR) caches and emits
  single-source, self-disabling tripwire alerts for held + high-conviction
  names — `flow_contract` / `flow_congress` / `flow_lobbying` / `flow_darkpool`
  (Quiver) and `dilution_watch` / `insider_cluster` (EDGAR, with dilution on a
  below-cost held name escalated to high). Each rule reads only its own cache,
  so EDGAR and Quiver never depend on each other. The Research universe gained a
  compact **Flow** column (signal pill + dark-pool DPI arrow, shown only when
  Quiver is configured), and the **Rotation flow component now folds in EDGAR**
  (insider clustering lifts it; capital raises drag it).
- **Industry-configurable (retarget to any sector/theme)**: the whole stack is
  driven by one research file per industry. Sector knobs moved out of code into
  a standard, schema-validated `meta.industry` block (`label`, `benchmark`,
  `sector_etfs`, `proxy_keywords`); `rotation.industry_config()` reads them per
  domain (sector ETFs default to none → relative strength simply doesn't compute
  for industries that don't declare them). `refresh-prices` warms each domain's
  own benchmark + ETFs; the AI narrative uses the industry label. New
  `ACTIVE_RESEARCH_DOMAIN` setting focuses the app on one industry at a time
  (sorted first in the domains list). Added `docs/adding-an-industry.md` + a
  copy-and-fill `docs/industry-template.research.json`. Critical-minerals reads
  identically — its knobs now live in its own file.
- **In-app industry admin (switch without a restart)**: a runtime active-industry
  pointer (`research/.active-domain.json`, gitignored; env is the fallback) plus
  `GET/POST /api/research/active` and `POST /api/research/industries` let you
  **switch the focused industry and scaffold a new one from the UI** — an
  IndustrySwitcher in the Research header (dropdown + "＋ New" form), not a value
  in a code/.env file. Switching persists server-side so all tabs follow.
- **Industry-fit rotation model**: `meta.industry.rotation_weights` (per-industry
  component weighting, auto-normalized) and `meta.industry.flow_signals` (which
  public-money-flow inputs apply — e.g. retail uses `["edgar"]` and drops the
  irrelevant federal-contract/lobbying/congress credit). Defaults preserve
  critical-minerals exactly.
- **Sharper rotation insight (local LLM)**: the rotation AI bundle now includes
  `names_to_watch` — the specific tickers where the holder's thesis and the live
  flow/filing/valuation signals line up (`rotation._confluence()`: conviction +
  oversold-vs-target + public-money flow + insider/dilution filings + near-term
  catalyst), each with plain reasons, dilution caveats, and the thesis +
  invalidation notes. The prompt is rewritten to lead with what changed, name
  the 1–2 names that matter and why, and end on one tripwire — still
  Python-computed numbers, no forecasts/buy-sell. Trend now accrues: a rotation
  history row is recorded once per day (deduped, demo-guarded) from
  snapshot()/narrative(), so "what changed" populates without the 4am job.
- **Rate-limit resilience**: the Quiver + EDGAR bulk refreshes now throttle and
  **preserve good cached data on a failed pass** (flagged `stale`) instead of
  overwriting it, so repeated runs / the nightly job *accumulate* coverage.
- **Deps**: `jsonschema==4.25.1`; market data, Quiver, EDGAR, and the rotation
  AI reuse the existing `httpx`/Ollama integration (no new deps). Tests:
  `test_research.py` (19), `test_market_data.py` (15), `test_quiver.py` (11),
  `test_rotation.py` (9), `test_edgar.py` (7), `test_signals_refresh.py` (1).

### Changed — June 2026 full-codebase review sweep
- **Mobile UI redesign**: new design system around the tusk-gold brand
  (semantic color tokens, 34pt tabular-numeral money type, uppercase
  letterspaced section labels), 14 reusable zero-dependency components,
  and rebuilt screens — Dashboard net-worth hero with 30-day delta and
  full-bleed sparkline, Transactions with debounced search / date-range
  chips / sticky day headers, Investments allocation bar, iOS-grouped
  Settings, branded pairing flow. Read-only design unchanged.
- **Security hardening**: TOTP secret encrypted at rest (lazy,
  migration-free); login lockout + TOTP replay rejection; demo refresh
  throttled; DEMO_LOCKED allowlist narrowed (setup endpoints blocked);
  CSV import capped at 10 MB with content-type check.
- **Sync integrity**: bulk transaction updates now bump `updated_at` so
  rule/tag changes reach the phone; mobile sync cursor only persists
  after all pages land; pairing stores `host_id` so Bonjour rediscovery
  works; schema migrations clear the stale cursor; iOS widget publishes
  after every sync and shows staleness on all sizes.
- **Performance**: merchant drill-down, monthly income-vs-spending, and
  rule application no longer scan/hydrate whole tables; Plaid sync stops
  re-querying rules per transaction; mobile applySync uses prepared
  statements (was one bridge round-trip per row).
- **Frontend health**: page-level smoke tests for all 21 pages plus a
  route ErrorBoundary (a crashing page now degrades to a friendly card
  with Copy-to-Assistant instead of white-screening the app); light
  theme fixed across charts; formatter/merchant-name helpers
  consolidated into lib/format; DashboardTiles and RetirementProjection
  monoliths split (4,117 → 290 lines); dialogs got aria-modal, Escape,
  and focus traps; sidebar grouped with unique icons.
- **Fixed**: CSV import ReferenceError (undefined API_BASE); mobile Top
  Categories GROUP BY bug; year dropdowns hardcoded through 2027; four
  null-shape page crashes caught by the new smoke tests; eternal
  "Loading…" on fetch errors in Insights.

### Added
- **Native iOS companion app** (currently in private TestFlight). New
  `mobile/` directory: Expo + React Native + TypeScript app that pairs
  with the laptop over home Wi-Fi via a one-time QR code, mirrors
  accounts / transactions / holdings / manual_assets to a local
  SQLite on the phone, and reads from that mirror so screens are
  instant and work when the laptop is asleep. Read-only by design;
  edits stay on the laptop. Includes a Demo Mode toggle that swaps
  the mirror to the laptop's synthetic dataset for safe screenshots.
- **`/api/mobile/*` namespace** on the backend, gated by per-device
  bearer tokens (`X-Device-Token`) issued through the QR pairing
  flow. New `DeviceToken` model, migration `0017_device_tokens`,
  `pair/start`, `pair/claim`, `manifest`, `sync`, and
  `devices/:id/revoke` endpoints. Auth uses `get_real_db` so the
  demo-mode cookie never breaks token lookup.
- **Bonjour/mDNS advertisement** (`services/bonjour.py`) on a daemon
  thread so Zeroconf I/O never blocks FastAPI startup. Advertises
  `_tuskledger._tcp.local.` so the iPhone re-discovers the laptop
  if its DHCP lease changes.
- **`LAN_SYNC_ENABLED` setting** in `backend/.env`. Tells the
  launchers (`Tusk Ledger.command` / `start.sh`) to bind the
  backend to `0.0.0.0:8000` instead of `127.0.0.1` so the phone
  can reach it. Startup guard in `main.py` updated to allow this
  bind alongside `DEV_BYPASS_AUTH=true` — the mobile API has its
  own auth, independent of session cookies.
- **"Pair phone" page** in the laptop frontend. Generates a code +
  QR via the existing `qrcode[pil]` dep, lists paired devices,
  supports per-device revoke.

### Changed
- **Dependency bumps applied directly** (Dependabot's first-week backlog,
  consolidated into one commit so the 12 auto-opened PRs close as superseded
  rather than each requiring a per-PR merge):
  - `sqlalchemy` 2.0.31 → 2.0.43 (patch — safe)
  - `bcrypt` 4.2.0 → **5.0.0** (major — covered by `test_auth_flow.py`)
  - `qrcode` 7.4.2 → **8.2** (major — only used in MFA setup)
  - `cryptography` 42.0.8 → **47.0.0** (5 majors — covered by `test_crypto.py`,
    the encrypt/decrypt round-trip is the load-bearing assertion)
  - `actions/checkout` v4 → v6, `actions/setup-python` v5 → v6,
    `actions/setup-node` v4 → v6 (GH Actions runner image bumps)
- **Deferred for separate sessions** (each needs the migration guide read first):
  - `react-router-dom` 6 → 7 (data routers, hook signature changes)
  - `recharts` 2 → 3 (chart API restructured)
  - `react-plaid-link` 3 → 4 (Plaid Link wrapper API)
  - `@vitejs/plugin-react` 4 → 6 (build-system shifts)
  - the `backend-minors` group of 9 minor bumps — left to next week's
    Dependabot run for proper per-dep changelog review

### Added
- Pinned runtimes via `.python-version` (3.12) and `.nvmrc` (22 LTS)
- `engines` field in `frontend/package.json` (Node ≥20, npm ≥10)
- `.github/dependabot.yml` opens grouped weekly PRs for backend, frontend,
  and GitHub Actions dependencies. Patches and minors are bundled per
  ecosystem; majors and React/Vite/Vitest stay per-PR for human review
- Pre-OSS-release test coverage expansion: 39 new tests across
  `test_crypto.py`, `test_auth_flow.py`, `test_alembic_migrations.py`,
  `test_sync_service.py`, `test_spending_summary_http.py`,
  `frontend/src/App.test.jsx`. Targets the highest-risk areas for
  runtime/dep upgrades — encryption, auth flow, migrations, Plaid sync,
  HTTP routing, and the auth-gated frontend routing
- CI workflow now runs Vitest on the frontend matrix and pip-audit /
  npm audit (soft-fail) on every push so security advisories surface
  in the run output

### Changed
- CI matrix bumped: Python 3.11/3.12 → **3.12/3.13**, Node 20 → **20/22**
- README "Prerequisites" updated to reflect the new pins

## [1.0.0] — 2026-04-30

Initial open-source release.
