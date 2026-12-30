import os
from pydantic_settings import BaseSettings


class Settings(BaseSettings):
    APP_NAME: str = "Tusk Ledger"
    DATABASE_URL: str = "sqlite:///./tuskledger.db"

    # Plaid configuration
    PLAID_CLIENT_ID: str = ""
    PLAID_SECRET: str = ""
    PLAID_ENV: str = "sandbox"  # sandbox | development | production

    # Auto-sync interval in hours
    SYNC_INTERVAL_HOURS: int = 6

    # Session signing key. If blank, a fresh random key is generated on
    # each backend start (invalidating prior sessions — fine for local use).
    # Set this to a long random string in .env to keep sessions alive
    # across restarts.
    SESSION_SECRET: str = ""

    # When true, verify the Plaid-Verification JWT on every incoming webhook.
    # Leave false for local tunneled dev; turn on once you're pointing Plaid
    # at a stable public URL.
    PLAID_WEBHOOK_VERIFY: bool = False

    # TEMPORARY development escape hatch: when true, skip the login page and
    # treat every request as authenticated. Intended for iterating on UI/API
    # changes without re-entering MFA on every restart. ALL gating is bypassed
    # while this is on — do not set this in any environment that touches real
    # Plaid production data. Flip back to false (or remove from .env) to
    # restore normal login + TOTP flow.
    #
    # Only covers the laptop itself. Other devices on the network still have
    # to log in (the phone app uses its own device token and is unaffected).
    DEV_BYPASS_AUTH: bool = False

    # Treat every device on the private network like the laptop, i.e. let
    # DEV_BYPASS_AUTH cover them too. That gives anyone on the Wi-Fi full
    # control, including approving trades when AGENT_TRADING_ARMED is on.
    TRUST_LAN_CLIENTS: bool = False

    # Extra hostnames (comma-separated) this API may be reached on, e.g. a
    # Cloudflare Tunnel domain. IPs, localhost and *.local always work; other
    # names are refused to stop DNS rebinding. See app/request_trust.py.
    ALLOWED_HOSTS: str = ""

    # Demo mode plumbing.
    #
    # The app boots both a "real" database (DATABASE_URL) and a "demo"
    # database (DEMO_DATABASE_URL) in one process. Each request picks one
    # via the `fintrack_mode` cookie — so a user can flip between their
    # real data and synthetic Alex Carter data without restarting the app.
    #
    # `DEMO_ENABLED` gates the entire feature. Turn it off and the demo
    # engine isn't created, the toggle disappears, and the demo router
    # 403s — useful if you want to run a "production-shaped" deploy without
    # any synthetic plumbing.
    DEMO_ENABLED: bool = True
    DEMO_DATABASE_URL: str = "sqlite:///./tuskledger_demo.db"
    DEMO_ENCRYPTION_KEY_FILE: str = "./.encryption_key.demo"

    # When DEMO_LOCKED=true, this instance is a public read-only demo
    # (e.g. demo.tuskledger.com). The whole app is forced into:
    #   - demo database for every request (cookie ignored — visitors
    #     can't bypass by clearing it)
    #   - read-only middleware on for every request (cookie ignored —
    #     visitors can't mutate anything)
    #   - no Plaid sync scheduler
    #   - no auto-backup of the SQLite file (demo DB is disposable;
    #     backups would just churn disk on a free-tier host)
    # This is the env var that turns a normal Tusk Ledger deployment
    # into a public demo instance. Default off; only flip on when the
    # bind is actually reachable from the public internet.
    DEMO_LOCKED: bool = False

    # ── LAN sync for the mobile app ───────────────────────────────
    #
    # Tusk Ledger normally binds to 127.0.0.1 — only the laptop's
    # browser can reach it. When LAN_SYNC_ENABLED=true we expect the
    # process to be bound to 0.0.0.0 (or a LAN-routable interface) so
    # a phone on the same Wi-Fi can hit the mobile sync endpoints.
    #
    # Two effects:
    #   1. The DEV_BYPASS_AUTH startup guard is loosened — non-localhost
    #      bind is OK because the mobile API has its own device-token
    #      auth (see routers/mobile.py). The web UI on the LAN is the
    #      user's deliberate choice on their own home network; treat it
    #      the same way the desktop session is treated.
    #   2. Bonjour advertisement (services/bonjour.py) registers
    #      _tuskledger._tcp.local. so the phone discovers the host
    #      without the user typing an IP.
    #
    # Off by default — enabling it is an explicit "I'm running this on
    # my home Wi-Fi and want my phone to see it" decision.
    LAN_SYNC_ENABLED: bool = False

    # ── Optional local LLM (Ollama) ───────────────────────────────
    # When LLM_ENABLED=true, the Dashboard's "AI narrative" card calls
    # Ollama at LLM_URL with LLM_MODEL to summarize this month's
    # spending in plain English. Off by default — the app works fine
    # without it. Demo mode renders canned narrative text so the
    # screenshots don't depend on Ollama being installed.
    #
    # Install Ollama:  curl -fsSL https://ollama.com/install.sh | sh
    # Pull the model:  ollama pull llama3.1:8b
    # Verify:          ./tuskledger doctor   (look for ollama_reachable)
    LLM_ENABLED: bool = False
    LLM_MODEL: str = "llama3.1:8b"
    LLM_URL: str = "http://127.0.0.1:11434"

    # ── Paychecks / pay schedules ─────────────────────────────────
    # Pay schedules (weekly, bi-weekly, semi-monthly, monthly) are learned
    # from deposit history; nothing about any one household is configured.
    # These only set the bank-holiday calendar used to move a payday that
    # lands on a weekend/holiday: "us" (US federal / Federal Reserve
    # holidays) or "none" (weekends only), plus optional extra local
    # holidays as comma-separated ISO dates.
    PAY_HOLIDAY_CALENDAR: str = "us"
    PAY_EXTRA_HOLIDAYS: str = ""
    # Where per-earner corrections (nickname, schedule, amount) are stored:
    # one small JSON file per database. Default: backend/var/pay_schedules/.
    PAY_SCHEDULE_DIR: str = ""
    # Where the saved answers of the Retirement, Trading Tax and Loans pages
    # are stored: one small JSON file per database. Default:
    # backend/var/plan_inputs/.
    PLAN_INPUTS_DIR: str = ""

    # ── Long-term-hold research layer ─────────────────────────────
    # Directory holding the PII-free research files (<domain>.research.json)
    # and the contract (research.schema.json). The research layer joins
    # this scored universe onto live holdings at query time — no balances
    # ever live in these files, so the directory is safe to commit to git
    # (which is exactly how the spec wants version history).
    #
    # Blank (the default) resolves to the repo-level ./research directory
    # (see services/research_store.py:research_dir). Override with an
    # absolute path — e.g. ~/.tuskledger/research — to keep the data
    # outside the repo. "~" is expanded.
    RESEARCH_DIR: str = ""

    # The app focuses on ONE industry/theme at a time. When several research
    # files exist in RESEARCH_DIR (e.g. critical-minerals + retail), this names
    # the active one — it sorts first so the UI defaults to it. Blank → the
    # first domain found. Set this to a file's meta.domain (e.g. "retail") to
    # switch the whole app's focus to a different industry. See the
    # "Adding an industry" guide in docs/.
    ACTIVE_RESEARCH_DOMAIN: str = ""

    # ── Market price data (research price chart) ──────────────────
    # The price chart pulls real monthly closes from a market-data provider.
    # Keyless sources (Stooq, Yahoo) are now bot-walled for server requests,
    # so set a free Twelve Data API key here for reliable price history:
    #   1. Sign up at https://twelvedata.com/pricing (Basic/free — no card)
    #   2. Copy the API key from the dashboard
    #   3. Put it in backend/.env as: MARKETDATA_API_KEY=your_key_here
    #   4. Restart the backend.
    # Free tier is ~800 calls/day / 8 per minute — plenty for the daily
    # refresh + on-demand chart loads. Leave blank to fall back to
    # best-effort keyless Yahoo (frequently blocked → "price unavailable").
    MARKETDATA_API_KEY: str = ""

    # ── Quiver Quantitative (public-purchase signals) ─────────────
    # Powers the Signals tab + the "Public activity" overlay in Research:
    # federal government contracts, congressional trades, insider Form-4
    # trades, and corporate lobbying — distilled into a direction (heating
    # up / steady / cooling) per name. Needs a paid Quiver API key:
    #   1. Sign up at https://api.quiverquant.com/ (Hobbyist ~$30/mo Tier 1
    #      covers congressional trades + government contracts; Trader ~$75/mo
    #      adds insider, lobbying, etc.)
    #   2. Put the key in backend/.env as: QUIVER_API_KEY=your_key_here
    #   3. Restart the backend.
    # Blank → the Signals tab shows a "connect Quiver" state and the
    # Research overlay is hidden; nothing else is affected.
    QUIVER_API_KEY: str = ""

    # ── SEC EDGAR (free, no key) ──────────────────────────────────
    # The EDGAR block in Signals / Research pulls each name's recent SEC
    # filings straight from the SEC — insider Form-4 activity (count-based,
    # which fills the gap left by Quiver's tier-gated insider feed), 8-K
    # material events, and S-1/424B capital-raise (dilution) flags. No key
    # is needed, but the SEC requires a descriptive User-Agent identifying
    # the caller with a contact address. Override only if you want your own
    # contact on the requests; the default is fine for local use.
    SEC_USER_AGENT: str = "TuskLedger/1.0 (+https://www.tuskledger.com)"

    # ── Agentic trading (experiment) ──────────────────────────────
    # JSONL decision log written by the agentic-trading executor
    # (app.agent_trading). The Agent Trading tab reads this file read-only.
    # Blank → defaults to backend/var/agent_trading/decisions.jsonl, and the
    # tab shows a "no runs yet" state until the experiment has run.
    AGENT_TRADING_LOG: str = ""
    # Persisted policy state (equity high-water mark + halt/pause flag) the broker
    # can't track for us. Blank → backend/var/agent_trading/state.json.
    AGENT_TRADING_STATE: str = ""
    # Live agent-activity event stream (the "watch it think" timeline), tailed by the
    # SSE endpoint. Blank → backend/var/agent_trading/events.jsonl.
    AGENT_TRADING_EVENTS: str = ""
    # The Analyst's trading philosophy (Gate 1 decision rules). One of:
    # signal_event | momentum | mean_reversion | rotation. See agent_trading/strategy.py.
    AGENT_TRADING_STRATEGY: str = "signal_event"
    # Human-in-the-loop approval queue: gate-approved orders awaiting the user's Approve/Reject
    # tap in the app. Blank → backend/var/agent_trading/proposals.json. Placement of an approved
    # proposal is bound to the user's in-app action — never an agent-callable path.
    AGENT_TRADING_PROPOSALS: str = ""
    # Failure-alert log (cycle errors, guardrail vetoes, drawdown halt, placement failures) the
    # tab + digest surface. Blank → backend/var/agent_trading/alerts.jsonl.
    AGENT_TRADING_ALERTS: str = ""
    # Encrypted store for the backend's own Robinhood agentic-MCP OAuth token (when Tusk Ledger is
    # the bound agent). Blank → backend/var/agent_trading/rh_agent.json.enc.
    AGENT_TRADING_AGENT_STORE: str = ""
    # LIVE arming. False (default) → even after Connect, Approve only marks approved; the backend
    # never places. Set true ONLY as the deliberate go-live step (Phase 4 of the runbook).
    AGENT_TRADING_ARMED: bool = False
    # Hard ceiling (USD) on TOTAL capital the sleeve may deploy. 0 = unlimited. Start small
    # (e.g. 300) to go live with a restriction, then raise it to scale up. Enforced by the gate
    # at generation, so an over-cap order never reaches the approval queue.
    AGENT_TRADING_MAX_DEPLOYED: float = 0.0
    # Drawdown breaker: halt NEW BUYS once the sleeve falls this far (fraction) below its
    # high-water mark. Sells/exits still run so the loop can cut risk. 0.15 = 15%. Junior miners
    # swing hard — widen it (e.g. 0.25) if the breaker trips on ordinary volatility.
    AGENT_TRADING_MAX_DRAWDOWN: float = 0.15
    # Stop-loss for the rotation strategy: propose selling a held name once it is this far
    # (fraction) below its reference price. The reference is what the bot paid for a position
    # it buys from now on, and the price on the day the rule first ran for anything it already
    # held — so switching this on never proposes a sale by itself. 0.08 = 8%; 0 = off.
    AGENT_TRADING_ROTATION_STOP_PCT: float = 0.08
    # Automatic cycles. Off by default. When on, the backend runs a cycle each market morning
    # (AGENT_TRADING_AUTORUN_TIME, US Eastern) and, every AGENT_TRADING_AUTORUN_WATCH_MINUTES
    # during market hours, checks whether a held name fell to its stop or a research rating
    # changed, and runs one then. A run first checks that the market is open, Robinhood is
    # connected, the loop isn't paused and the account read is clean; if not, it skips and
    # records why. A cycle only QUEUES orders — each one still needs Approve in the app.
    AGENT_TRADING_AUTORUN: bool = False
    AGENT_TRADING_AUTORUN_TIME: str = "10:00"
    AGENT_TRADING_AUTORUN_WATCH_MINUTES: int = 30
    # Show a desktop notification (macOS) when an automatic run queues an order to approve,
    # or when the morning run had to be skipped.
    AGENT_TRADING_AUTORUN_NOTIFY: bool = True
    # Order type for live placement. "market" = fractional shares, instant fill, but exposed to
    # slippage on thin names. "limit" = a marketable limit a few bps through the last price —
    # whole-share only (Robinhood limit orders aren't fractional), with a hard cap on the fill
    # price. Recommended for the illiquid critical-minerals juniors.
    AGENT_TRADING_ORDER_TYPE: str = "market"
    # How far through the last price a marketable limit sits, in basis points (25 = 0.25%). Only
    # used when AGENT_TRADING_ORDER_TYPE="limit". Buy sits ABOVE last, sell BELOW.
    AGENT_TRADING_LIMIT_BPS: float = 25.0
    # Event-risk gate (free, EDGAR-driven): defer a NEW buy when the name filed a capital raise
    # (S-1 / S-3 / 424B shelf takedown) within this many days — the top drawdown source for
    # pre-revenue juniors. Held names are never force-sold by it (flagged only). 0 = gate off.
    # Reads the per-domain EDGAR activity cache (warmed by the daily job); cold cache = no-op.
    AGENT_TRADING_DILUTION_LOOKBACK_DAYS: int = 21
    # FRED (free, no key needed for the public series endpoint; a key raises limits). When a
    # domain declares macro/commodity series in meta.industry.fred_series, their 3-mo change is
    # blended into the sector-tailwind theme. Blank → key-less fetch (still works) or ETF-only.
    FRED_API_KEY: str = ""
    # Finnhub (free tier: estimates + earnings calendar + company news). Powers the earnings-date
    # buy-gate (no new buys within N days of a print) and an estimate-revision tilt to the rotation
    # score. Blank → both features are inert (no gate, no tilt); nothing else is affected.
    FINNHUB_API_KEY: str = ""
    # Earnings-date gate: defer a NEW buy within this many days of the name's next earnings date
    # (event risk). 0 = off. Needs the Finnhub earnings cache (daily job); cold cache = no-op.
    AGENT_TRADING_EARNINGS_BLACKOUT_DAYS: int = 5
    # On-device voice for the 'Ask Tusk' assistant. Both engines are optional and run locally on
    # Apple Silicon — Parakeet STT (pip install parakeet-mlx) + Kokoro-82M TTS (pip install kokoro).
    # False/missing models → the assistant stays text-only (the UI hides the mic). Nothing leaves
    # the machine. See services/voice.py for install steps.
    VOICE_ENABLED: bool = False
    VOICE_TTS_VOICE: str = "af_heart"
    # The assistant's name/persona (the "Jarvis" identity). Character is fixed in
    # services/assistant_persona.py; only the name is configurable.
    ASSISTANT_NAME: str = "Tusk"
    # Where thumbs up/down feedback + learned routing overrides are stored.
    # Blank → backend/var/assistant_feedback/.
    ASSISTANT_FEEDBACK_DIR: str = ""

    class Config:
        env_file = ".env"
        env_file_encoding = "utf-8"


settings = Settings()
