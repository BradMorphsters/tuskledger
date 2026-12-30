# Tusk Ledger — iOS app

Native(-ish) iPhone client for Tusk Ledger. Built with Expo + React
Native + TypeScript. Talks to your **laptop** over your **home Wi-Fi**, or from
anywhere through [Tailscale](https://tailscale.com) (see [Away from home](#away-from-home)).

The phone keeps a local SQLite mirror of your accounts and
transactions, syncs deltas from the laptop in the background, and
renders everything from local storage — so the app feels instant and
keeps working when the Wi-Fi drops or the laptop is asleep.

By design, the phone is **read-only** for your finances. Edits,
categorization, budgets — that all stays on the laptop. The one thing it can
do is answer the trading bot's orders, once you allow it (see
[Agent trading](#agent-trading)).

---

## Architecture, in one paragraph

When `LAN_SYNC_ENABLED=true` is set on the laptop's backend, FastAPI
binds to `0.0.0.0:8000` and exposes `/api/mobile/*`. Those endpoints
are authenticated by **device tokens** (not session cookies), issued
once through a QR-code pairing flow. The phone stores the token in iOS
SecureStore and sends it as `X-Device-Token` on every request.
`GET /api/mobile/sync?since=<cursor>` returns rows whose `updated_at`
is at or after the cursor; the phone applies them to its local SQLite
mirror in a single transaction and persists the new cursor. All UI
reads come from SQLite.

```
       ┌──────────────────┐                      ┌────────────────────┐
       │  laptop          │   home Wi-Fi (HTTP)  │  iPhone            │
       │                  │                      │                    │
       │  Plaid → Postgres│ ───/api/mobile/sync─▶│  SyncManager       │
       │  + FastAPI       │                      │   ↓ delta upsert   │
       │                  │                      │  SQLite mirror     │
       │                  │                      │   ↓ all reads      │
       │                  │                      │  Home / Spending…  │
       └──────────────────┘                      └────────────────────┘
```

---

## One-time setup

### 1. Backend — turn on LAN sync

Add to `backend/.env`:

```
LAN_SYNC_ENABLED=true
```

Install the new Python deps (Bonjour for auto-discovery):

```sh
cd backend
source venv/bin/activate     # or however you activate yours
pip install -r requirements.txt
```

Run uvicorn bound to **all interfaces**, not just localhost. The
`./start.sh` shipped with Tusk Ledger binds to `127.0.0.1` — for LAN
sync, run it manually:

```sh
cd backend
uvicorn app.main:app --host 0.0.0.0 --port 8000 --reload
```

You should see this line in the logs:

```
[bonjour] advertising _tuskledger._tcp.local. at 192.168.1.42:8000
```

If you don't, the phone can still pair via QR — Bonjour is convenience,
not a requirement.

> `LAN_SYNC_ENABLED=true` is required to permit the LAN bind alongside
> `DEV_BYPASS_AUTH=true`. The startup guard in `main.py` would
> otherwise refuse to boot. The mobile API has its own device-token
> auth, so DEV_BYPASS_AUTH on the web UI only affects the laptop
> browser, not the phone.

### 2. Mobile — install dependencies

```sh
cd mobile
npm ci
```

`npm ci` installs exactly what `package-lock.json` pins. Run it again after
pulling changes that touch the lockfile.

You'll need:

- Node 22.13+ (or 24.3+) and npm.
- The Expo CLI is invoked via `npx`; nothing global to install.
- Expo Go on your iPhone (App Store, free) — for the fastest "see it
  on the phone" loop. **Note:** Expo Go must support SDK 58;
  if the App Store version doesn't yet, use a development build. For QR scanning you need a development build
  (Step 4) or just use the manual-code fallback while testing.

### 3. Run in Expo Go (fastest)

```sh
cd mobile
npm start
```

Press `i` in the Expo CLI to open in the iOS simulator, or scan the
shown QR with your iPhone's Camera app to launch in Expo Go.

In Expo Go, the camera-based QR pair flow is unavailable; tap **Enter
code manually** instead. On the laptop, open Tusk Ledger →
**Pair phone** in the sidebar, click **Generate code**, and type the
laptop IP + the 8-character code into the app.

### 4. Run a development build (camera + full native)

For QR scanning, Bonjour discovery, and TestFlight, you need a
development build instead of Expo Go.

```sh
cd mobile
npm install -g eas-cli
eas login                     # sign in with your Apple/Expo account
eas build:configure
eas build --profile development --platform ios
```

EAS prompts you to set up provisioning. When it finishes, install the
build via the link it prints (also visible at expo.dev). Now `npm
start` will boot into your dev build, which has the camera plugin and
local network entitlements baked in.

**A change in native modules needs a new build.** JavaScript changes reach
an installed dev build through `npm start`; native code does not. Version
0.3.0 added `react-native-svg`, `expo-local-authentication`, `expo-haptics`,
`expo-audio`, `expo-background-task` and `expo-task-manager` (plus `@react-navigation/stack`, JavaScript only), so run
`npm ci` and then a fresh `eas build`. Don't
point an older build at this version: react-native-svg stops the app at
launch when its native half is missing. Version 0.4.0 moved to Expo SDK 58
(React Native 0.88), which changes the native half of everything and needs
iOS 16.4 or later.

### 5. Pair the phone

1. On the laptop browser, open Tusk Ledger → **Pair phone** in the
   sidebar.
2. Click **Generate code**. A QR appears.
3. On the phone, open Tusk Ledger.
4. Tap **Allow camera** → point at the QR. Done.

The phone immediately runs its first full sync. After that, it
incremental-syncs every 5 minutes when the app is open + on every
foreground.

---

## Going to TestFlight

You'll need:

- An [Apple Developer Program](https://developer.apple.com/programs/)
  membership ($99/year).
- A unique Bundle ID. Default is `com.tuskledger.mobile` — change it
  in `app.json` if you want.
- An App Store Connect record for the app (create at
  https://appstoreconnect.apple.com).

Then:

```sh
cd mobile
eas build --profile preview --platform ios   # internal-distribution build
eas submit --platform ios                    # uploads to App Store Connect
```

EAS handles signing, provisioning profiles, and the upload. Once the
build is processed in App Store Connect (15–30 min), invite testers
under TestFlight → Internal Testing.

**Reminder:** TestFlight builds connect to *your home laptop's IP*
just like the dev build. If a tester wants to actually use the app
they need to be on your home Wi-Fi at the moment they pair. There's
no cloud server involved — that's the whole point of this
architecture.

---

## Away from home

Install Tailscale on the laptop and the phone, signed in to the same account,
and keep the laptop awake with Tusk Ledger running. There is nothing to set in
the app: after the next sync at home, Settings → Connection → Away from home
says "Through Tailscale".

- The laptop reports its Tailscale address in `/api/mobile/manifest`
  (`remote_url`), and the phone saves it next to the home one.
- `src/sync/connect.ts` picks the address: Tailscale if it answers, otherwise
  home. An address must first answer `/api/mobile/hello` with the paired
  laptop's id. That request carries no token, so a stranger's device that has
  the laptop's address on another Wi-Fi never receives it.
- Traffic is plain HTTP inside Tailscale's encryption. `app.json` has an App
  Transport Security exception for Tailscale's range, 100.64.0.0/10.
- Only the paired phone's token is accepted there. Everything else needs the
  Tusk Ledger login, as on the home Wi-Fi (`backend/app/request_trust.py`).
  Leave `TRUST_LAN_CLIENTS` off.
- Tailscale lets your own devices reach every port on each other. An access
  rule that allows only the phone to the laptop's port 8000 is tighter.

---

## Without the laptop

Every screen reads the copy on the phone, however old, and opens without
waiting for the network. What needs the laptop: new data, changing demo mode,
speech to text, and Ask questions outside `src/ask/intent.ts`.

- An address check that fails counts for 30 seconds, so only the first request
  waits (6 seconds at most). A sync and a return to the app always check again.
- After a failed sync, Ask gives the laptop 1.5 seconds before the phone
  answers by itself.
- Nothing may erase the copy before its replacement has arrived.

---

## Agent trading

The **Trading** tab shows the bot's orders waiting for an answer, the
last week's, and what the bot holds. Approve and Reject work like the ones on
the laptop's Agent Trading page, and run the same code there. Nothing is
mirrored or queued: the page asks the laptop each time, and without the laptop
there are no buttons.

**Turning it on.** Being paired is enough to see orders, not to answer them.
On the laptop: Agent Trading → "Approve from your phone" → Allow. On the phone:
Scan code. Stop on the same card takes the permission back, and so does
unpairing on either side.

**Why a second secret.** The pairing token crosses the home Wi-Fi unencrypted
on every request, so it must not be enough to spend money. The code on the
laptop's screen holds a key that the camera reads and the network never
carries. Each decision is signed with it (`src/trading/sign.ts` and
`backend/app/services/phone_approvals.py`; change them together) over the
action, the order, the exact line shown on the phone, and a one-time challenge
that lasts two minutes. A copied request can't be replayed, or changed into
another order.

- Approve also asks for Face ID or the passcode. A phone without a passcode
  can't approve.
- A proposal older than two hours can't be approved.
- When an answer gets lost, the phone looks the order up and never sends the
  approval again. If it still can't tell, it says to check Robinhood.
- The key is readable only while the phone is unlocked and never leaves this
  phone, so a new phone needs a new code.

---

## How sync actually works

- **Cursor:** the phone stores `server_time` from the previous
  response and sends it as `?since=…` next time. The backend filters
  rows by `updated_at >= since`. We use server time (not
  `max(updated_at)`) so rows updated mid-request aren't lost.
- **Full vs. incremental:** first sync after pair has no cursor →
  full table dump. Settings → "Resync from scratch" forces this any
  time. Schema bumps in `db/sqlite.ts` also trigger a full re-pull.
- **Pagination:** transactions are paged at 2000 per response with a
  `has_more` flag. The SyncManager drains the page chain on a single
  `syncNow()` call, up to a `MAX_PAGES_PER_SYNC` safety stop.
- **Deletions:** v1 doesn't propagate deletions through the delta
  endpoint. Plaid rarely deletes transactions; when it does
  (chargeback reversals), the local mirror keeps a stale row until
  the next "Resync from scratch." This is a deliberate v1 trade-off.
- **Auth failure:** a 401 anywhere in the sync loop wipes the local
  token + mirror and bounces the user back to the pairing screen.
  The laptop's "Devices → Revoke" button works this way: revoke,
  next sync 401s, phone re-pairs.
- **Insights (schema_version ≥ 5):** after the delta pages drain, the
  phone calls `GET /api/mobile/insights` once and caches the JSON in
  the SQLite `meta` table (`src/insights/store.ts`). It carries the
  laptop-computed **safe-to-spend** estimate and the **weekly digest** —
  the same numbers the laptop Dashboard shows — so the phone never
  re-derives paycheck cadence, bill de-dup or budget pace. A laptop on
  an older backend 404s and the cards simply stay hidden.
- **Documents:** the pages under "More" are worked out on the laptop.
  `GET /api/mobile/docs` returns ten JSON documents (recurring, cashflow,
  loans, goals, paychecks, retirement, investments, research, bills,
  account_history), built by `backend/app/services/mobile_docs.py` from the
  functions the web pages use. The phone fetches them after a sync, at most
  every 15 minutes or whenever you pull to refresh, and keeps each one in the
  `meta` table (`src/docs/store.ts`), so the pages work offline and say how
  old they are. One document failing leaves the others, and its own last copy,
  alone. Unpairing, a resync and the demo switch wipe them all.
  An older laptop answers 404 and the "More" rows stay hidden. A laptop
  running with `--reload` picks the endpoint up by itself; the phone needs the
  new build. The shapes are in `src/docs/types.ts`: change them together with
  the Python, and raise the document's version on both sides if a field goes
  away or changes meaning.

- **In the background:** while paired, the phone asks iOS for a refresh at
  most every 30 minutes (`src/sync/background.ts`): find the laptop, sync, then
  the alerts and the widget. iOS picks the moment, often overnight on a
  charger, and may skip days for an app that is rarely opened. It works only
  where the laptop can be reached. The switch is iOS Settings → Tusk Ledger →
  Background App Refresh. Because the screen may be locked then, the token and
  the app's settings are readable from the first unlock after a restart
  (`src/state/keychain.ts`), not only while unlocked.

## Tabs and pages

Five tabs, each with its own stack (`src/navigation/`):

- **Home** — net worth, Needs attention, this month, the weekly digest,
  upcoming bills, budgets, spending pace, recent activity, and safe-to-spend
  last. A section with nothing to say is hidden. The gear opens Settings.
- **Spending** — one month at a time: total and comparisons, category ring,
  budget, six months of bars, top merchants, latest transactions.
- **Wealth** — net worth / assets / liabilities over time, own against owe,
  every account, investments, debt. Opens **Investments** for all holdings.
- **Trading** — the bot's orders and holdings (see
  [Agent trading](#agent-trading)). A badge counts the orders waiting.
- **Ask** — Ask Tusk (see below).

Pushed on top of any tab, so back returns to where you were:

- **Transactions** — search, a Filters sheet, removable chips, count and net.
  Limited to one account it also shows that account's balance and flow.
- **Category** and **Merchant** — a year of bars and the transactions behind
  them. A merchant page also hints when a charge looks recurring.
- **Holding** — one security across every account that holds it.
- **Settings**
- From "More" on Spending: **Recurring**, **Cash flow** (forecast and
  calendar) and **Paychecks**.
- From "More" on Wealth: **Loans** (and a page per **Loan**), **Goals**,
  **Retirement**, **Performance**, **Tax watch** and **Research**.

Those pages show the laptop's figures and do no projections of their own. When
the laptop has no saved inputs of yours, Retirement uses the standard starting
assumptions and Tax watch the default tax rates, and both say so on screen.
Retirement gives a verdict only on your own inputs.

Two numbers that look alike differ on purpose: "Spending" subtracts refunds,
while the pace card counts purchases before refunds, like the laptop's tile.
Closed accounts keep their history but count in no total.

## Look, charts and privacy

- **Theme** — `src/theme.ts` holds a dark and a light palette. Components
  read colours through `useTheme()` and build styles with `makeStyles()`;
  there is no static `colors` export. Settings → Appearance picks System,
  Light or Dark.
- **Charts** — `src/charts/` draws with react-native-svg: `LineChart`
  (net worth, spending pace), `DonutChart` (allocation, categories),
  `BarChart` (months), and `Spark` (account rows). Import from `src/charts`. The maths is in
  `scale.ts` and `path.ts`, free of React Native so Node can test it.
- **App lock** — off by default. `LockGate` wraps the app and renders no
  screens at all while locked. The phone's passcode always works as the
  fallback. Sync runs above the gate, so it continues while locked.
- **App-switcher cover** — `PrivacyShield` puts an opaque screen over
  everything whenever the app isn't active.
- **Hide amounts** — a single figure goes through `MoneyText`, a sentence
  with figures through `MaskedText`, a chip gets the `money` prop, and
  accessibility labels use `say()` from `useMask()`. Use one of these for
  any new figure or it will show while amounts are hidden. Chart shapes and
  progress bars stay visible. New notifications are worded without figures
  (`buildAlerts(…, hideAmounts)`); ones already delivered keep theirs. The
  widget gets a snapshot without figures (`src/widget/snapshot.ts`).
- **Across a lock** — locking unmounts every screen. The Ask chat
  (`src/ask/chatStore.ts`), the Transactions filters and the Spending month
  (`src/state/viewStore.ts`) wait in memory, never on disk, and
  `resetMirror()` wipes them.
- **Haptics** — `src/haptics.ts`, a no-op when the module is missing or the
  Settings switch is off.

## Intelligence on the phone

- **Safe to spend + "Can I afford this?"** — the last card on
  Home (it's a paycheck-cycle number; net worth leads). Type an amount and `src/insights/afford.ts` answers
  yes / tight / no from the cached breakdown, offline. The verdict
  ladder: fits inside safe-to-spend → yes; eats into the usual-spending
  allowance → tight; would need the bill reserve → no.
- **This week** — the weekly digest card: spend vs last week, income,
  unusually large charges, possible price hikes, first-time merchants,
  budget pace, net-worth delta. Its bills are left out; Home lists them live.
- **Alerts** (Settings → Alerts, off by default) — local notifications
  decided on the phone after each sync from the mirror + cached
  insights (`src/alerts/rules.ts`, pure and unit-tested): bill due
  tomorrow/today or past its date (unless nothing is owed or the laptop has
  seen it paid), budget line past 80% / 100%, spending above the usual pace
  (Home's rule, once a month), unusually large
  charge, possible price hike, and the Sunday "week in review is ready".
  "Orders to approve" is a separate switch, turned on when you allow the phone
  to approve: one alert per waiting order, and tapping it opens the order. With
  the app closed it depends on iOS's background refresh, so it can come late or
  not at all. The laptop's Agent Trading page has a dependable one that goes
  through Reminders and iCloud (`backend/app/agent_trading/phone_alert.py`).
  A fired-key ledger in `meta` means each event notifies once; at most
  four banners per sync. Nothing is sent to any server — no APNs, no
  device token leaves the phone.
- **Widget** (not in the build yet: it needs the App Group registered in
  Apple's portal, `ios.entitlements` in `app.json` and
  `@bacons/apple-targets`) — total cash and this month's net, plus net worth,
  the next unpaid bill and two Lock Screen sizes. iOS redacts the figures
  while the phone is locked. With Hide amounts on it says "Amounts hidden",
  and before the first sync it asks to open the app; the made-up sample is
  for the widget gallery only.

- **Ask** tab — Ask Tusk on the phone. Questions go to the laptop's
  grounded assistant (`POST /api/mobile/ask`, schema_version ≥ 6) and the
  answer shows where it came from. Off Wi-Fi, `src/ask/intent.ts` +
  `src/ask/local.ts` answer the common questions (spend by category /
  store / period, income, balances, net worth, bills, budget, biggest
  purchases) straight from the SQLite mirror and say "answered on this
  phone". Anything else waits for the laptop. Read-only, insight-only;
  chat history lives in memory for the session.
  The microphone (`src/ask/MicButton.tsx`, `voice.ts`) records up to a
  minute, sends it to `POST /api/mobile/voice/transcribe` and puts the words
  in the box without sending them. It shows only when
  `GET /api/mobile/voice/status` says the laptop can transcribe.

- **Flag an answer** — 👍/👎 under every Tusk reply (👎 asks for an optional
  note). `src/ask/flags.ts` queues flags in the `meta` table while offline
  and sends them to the laptop's review log after each sync
  (`POST /api/mobile/ask/feedback`); Settings → Ask Tusk shows sent /
  waiting counts. Same log as the web app's thumbs — read it at
  `/api/assistant/feedback/review?format=md` on the laptop.

Pure-function tests run in plain Node 22.18 or later: `npm test` runs every
`scripts/test-*.mjs`.

Build note: `plugins/withoutPushEntitlement.js` removes the `aps-environment`
entitlement that prebuild's auto-applied expo-notifications plugin adds.
Without it the ad-hoc EAS build fails at signing ("provisioning profile
doesn't support the Push Notifications capability"). Local notifications
don't need APNs.

---

## Troubleshooting

**"Couldn't reach 192.168.1.x:8000"**
→ The laptop is asleep, Tusk Ledger isn't running, or you're not on
the same Wi-Fi (or, away from home, Tailscale is off on either device). Check that uvicorn is bound to `0.0.0.0` (not
`127.0.0.1`) and that `LAN_SYNC_ENABLED=true` is set.

**"Pairing code expired"**
→ The 5-minute window passed before you scanned. Click **Generate
code** again on the laptop.

**"Pairing code not recognized"**
→ The code's been claimed already (single-use), or you typed it
wrong. Generate a fresh one.

**Camera permission denied**
→ iOS Settings → Tusk Ledger → Camera → On. Or use the
**Enter code manually** flow.

**Sync says "Offline" even on Wi-Fi**
→ Open Settings → check the laptop hostname there. If it's empty or
mismatches, the manifest call is failing. Most likely cause:
NSAllowsLocalNetworking didn't take effect (this happens with old
Expo Go builds). Use a development build instead.

**Local Network permission prompt never appeared**
→ iOS only asks once per app install. To re-trigger:
Settings → Tusk Ledger → toggle Local Network off then on, or delete
and reinstall.

---

## Demo mode

**Settings (gear on Home) → Switch to demo mode.** The phone wipes its local copy
and pulls synthetic data from the laptop's demo database
(`tuskledger_demo.db`, ~12 months of fake "Alex Carter" transactions
+ accounts). The Sync badge in the top-right of every screen turns
into a bright orange **DEMO** pill so it's unmistakable in screenshots.

Use this when:
- You want to share a screenshot of the app without exposing real
  balances.
- Showing the app to someone (friend, dev, beta tester) and don't want
  them to see real numbers.

The toggle is gated by the laptop's `DEMO_ENABLED` setting (default
`true`). If the laptop has `DEMO_ENABLED=false`, the toggle in
Settings is greyed out.

Switching modes is reversible — **Exit demo mode** in Settings wipes
the synthetic data and re-pulls your real finances.

## What's NOT in v1

- Bonjour discovery on the phone — code's wired up via
  `react-native-zeroconf` but only fires inside development/TestFlight
  builds. The QR carries the host directly so the phone doesn't need
  mDNS to function on first pair.
- Server push (APNs). Alerts are local notifications computed on the
  phone at sync time — see "Intelligence on the phone" above.
- Apple Watch complications.
- Two-way sync. Apart from answering the bot's orders, the phone is read-only
  by design.
- Plaid Link from the phone. Adding accounts stays on the laptop.
- Native screens optimization. Currently disabled via
  `enableScreens(false)` in `App.tsx` to dodge a react-native-screens
  v4 + Fabric prop-type bug. Re-enable once upstream patches it.

---

## File map

```
mobile/
├── App.tsx                       # root: pairing vs navigator, sync, lock
├── app.json                      # Expo config + iOS Info.plist entries
├── eas.json                      # EAS Build profiles
├── package.json
├── tsconfig.json
└── src/
    ├── theme.ts                  # palettes, useTheme/makeStyles, formatters
    ├── haptics.ts                # expo-haptics wrapper (no-op if absent)
    ├── navigation/
    │   ├── types.ts              # route names, params, typed hooks
    │   └── RootNavigator.tsx     # five tabs, one JS stack each
    ├── charts/                   # LineChart, DonutChart, BarChart, Spark (svg)
    ├── privacy/
    │   ├── policy.ts             # lock rules + masking (pure, tested)
    │   ├── store.ts              # settings, lock state, changeLock
    │   ├── LockGate.tsx          # wraps the app; Face ID / passcode screen
    │   └── PrivacyShield.tsx     # app-switcher cover
    ├── db/
    │   ├── sqlite.ts             # SQLite open/migrate, applySync, reset
    │   ├── queries.ts            # shared reads: totals, lists, budgets
    │   ├── homeQueries.ts        # everything Home shows, in one read
    │   ├── spendingQueries.ts    # Spending, Category, Merchant, filters
    │   └── wealthQueries.ts      # Wealth, Investments, Holding
    ├── home/                     # Home sections; attention.ts = the rules
    ├── spending/                 # Spending sections, SQL, filters, month maths
    ├── wealth/                   # Wealth sections; math.ts = the numbers
    ├── docs/                     # the laptop's documents
    │   ├── types.ts              # their shapes (the contract)
    │   ├── logic.ts              # when to fetch, what to keep (pure, tested)
    │   ├── store.ts              # cache, fetch, useDoc()
    │   ├── DocScreen.tsx         # frame every document page uses
    │   ├── summaries.ts          # the one-line "More" summaries (pure, tested)
    │   └── MoreLinks.tsx         # the "More" rows
    ├── recurring/ cashflow/ paychecks/   # pages under Spending → More
    ├── planning/ investing/              # pages under Wealth → More
    ├── trading/                  # the bot's orders: key, signature, sheet, store
    ├── insights/
    │   ├── store.ts              # cached /insights payload (meta table + Zustand)
    │   └── afford.ts             # "can I afford this?" pure verdict function
    ├── ask/
    │   ├── intent.ts             # on-device question → intent (pure, tested)
    │   ├── local.ts              # answers intents from the SQLite mirror
    │   └── flags.ts              # 👍/👎 queue → laptop review log
    ├── alerts/
    │   ├── rules.ts              # pure alert rules + dedupe ledger
    │   ├── scheduler.ts          # runs after sync; opt-in flag; fired keys
    │   └── notify.ts             # expo-notifications wrapper (no-op if absent)
    ├── sync/
    │   ├── api.ts                # HTTP client, errors
    │   ├── manager.ts            # the sync engine + Zustand store
    │   ├── refresh.ts            # pull-to-refresh sync + haptic
    │   ├── storage.ts            # SecureStore wrappers
    │   └── types.ts              # wire-format types matching backend
    └── screens/
        ├── PairingScreen.tsx     # QR + manual code first-run
        ├── HomeScreen.tsx        # Home tab
        ├── SpendingScreen.tsx    # Spending tab
        ├── WealthScreen.tsx      # Wealth tab
        ├── TransactionsScreen.tsx# searchable list, infinite scroll
        ├── InvestmentsScreen.tsx # portfolio, allocation, holdings
        ├── CategoryScreen.tsx    # pushed details: category, merchant,
        ├── MerchantScreen.tsx    #   holding
        ├── HoldingScreen.tsx
        ├── RecurringScreen, CashFlowScreen, PaychecksScreen,
        │   LoansScreen, LoanScreen, GoalsScreen, RetirementScreen,
        │   PerformanceScreen, TaxWatchScreen, ResearchScreen,
        │   AgentTradingScreen (.tsx)
        ├── AskScreen.tsx         # Ask Tusk chat (laptop brain + offline fallback)
        └── SettingsScreen.tsx    # paired host, sync, theme, privacy, alerts
```
