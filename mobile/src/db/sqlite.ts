/**
 * Local SQLite mirror of the laptop's accounts + transactions.
 *
 * Why a mirror at all (vs. the phone fetching on-demand):
 *
 *   1. Speed. Reads happen against the device's flash, not the LAN.
 *      Opening the app at a checkout line should never spin.
 *   2. Offline. Train, plane, basement of a parking garage — the app
 *      stays useful, just stops getting fresh data.
 *   3. Render predictability. UI screens query SQLite the same way
 *      whether the sync just succeeded, failed, or never ran.
 *
 * Schema: deliberately a NEAR-mirror of the backend, not a 1:1 copy.
 * We carry only what the phone screens actually use (no audit fields,
 * no Plaid IDs, no tax_bucket etc.). When new mobile features need a
 * field, add a column AND bump SCHEMA_VERSION so existing installs
 * re-pull from scratch on next launch.
 *
 * `applySync()` upserts deltas in a single transaction, atomically. A
 * failed sync leaves the previous state intact — no half-updated rows.
 */
import * as SQLite from 'expo-sqlite';
import { forgetChat } from '../ask/chatStore';
import { forgetViews } from '../state/viewStore';
import type {
  AccountWire,
  BudgetWire,
  HoldingWire,
  ManualAssetWire,
  NetWorthSnapshotWire,
  SecurityWire,
  TransactionWire,
  UpcomingBillWire,
} from '../sync/types';

const DB_NAME = 'tuskledger.db';
// 3: added manual_assets — without those, the phone's net worth was
//    missing homes, vehicles, and non-Plaid liabilities.
// 4: added budgets + budget_categories (read-only Budgets card).
// 5: added upcoming_bills (derived mortgage/CC due dates teaser).
// 6: added transactions.is_refund so the phone's income / spending /
//    budget sums net refunds the same way the laptop does (backend 0021).
// 7: added accounts.status + closed_at so closed accounts keep their
//    history but drop out of balances and filter chips.
// Bumping forces a one-time wipe + full re-pull on next launch — fine
// because the mirror is disposable and the laptop is the source of truth.
const SCHEMA_VERSION = 7;

// Cache the open-AND-migrate promise, not the handle. Caching the handle
// before migrate() finished let concurrent callers at launch (first sync,
// hydrateLastSyncedAt, hydrateInsights) use the database mid-migration:
// on the v7 bump the first sync prepared its accounts INSERT against the
// old table and failed with "table accounts has no column named status".
// Every caller now waits for the same open + migrate to complete.
let _dbPromise: Promise<SQLite.SQLiteDatabase> | null = null;

export function getDb(): Promise<SQLite.SQLiteDatabase> {
  if (!_dbPromise) {
    _dbPromise = (async () => {
      const db = await SQLite.openDatabaseAsync(DB_NAME);
      await migrate(db);
      return db;
    })().catch((err) => {
      // Let the next caller retry instead of caching the failure forever.
      _dbPromise = null;
      throw err;
    });
  }
  return _dbPromise;
}

// Every mirrored table (everything except `meta`). Dropped and re-created
// on a SCHEMA_VERSION bump — see migrate().
const MIRROR_TABLES = [
  'accounts', 'transactions', 'securities', 'holdings', 'net_worth_snapshots',
  'manual_assets', 'budgets', 'budget_categories', 'upcoming_bills',
];

const SCHEMA_SQL = `
    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS accounts (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      custom_name TEXT,
      type TEXT NOT NULL,
      subtype TEXT,
      institution_name TEXT,
      mask TEXT,
      current_balance REAL,
      available_balance REAL,
      currency TEXT,
      updated_at TEXT,
      status TEXT NOT NULL DEFAULT 'active',
      closed_at TEXT
    );
    CREATE TABLE IF NOT EXISTS transactions (
      id INTEGER PRIMARY KEY,
      account_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      merchant_name TEXT,
      amount REAL NOT NULL,
      date TEXT NOT NULL,
      pending INTEGER NOT NULL DEFAULT 0,
      category TEXT,
      custom_category TEXT,
      is_transfer INTEGER NOT NULL DEFAULT 0,
      is_refund INTEGER NOT NULL DEFAULT 0,
      notes TEXT,
      updated_at TEXT
    );
    CREATE INDEX IF NOT EXISTS ix_transactions_date ON transactions(date DESC);
    CREATE INDEX IF NOT EXISTS ix_transactions_account_id ON transactions(account_id);
    CREATE INDEX IF NOT EXISTS ix_transactions_category ON transactions(category);

    CREATE TABLE IF NOT EXISTS securities (
      plaid_security_id TEXT PRIMARY KEY,
      ticker_symbol TEXT,
      name TEXT,
      type TEXT,
      close_price REAL,
      close_price_as_of TEXT,
      is_cash_equivalent INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT
    );
    CREATE TABLE IF NOT EXISTS holdings (
      id INTEGER PRIMARY KEY,
      account_id INTEGER NOT NULL,
      plaid_security_id TEXT NOT NULL,
      quantity REAL NOT NULL,
      institution_price REAL,
      institution_value REAL,
      cost_basis REAL,
      iso_currency_code TEXT,
      updated_at TEXT
    );
    CREATE INDEX IF NOT EXISTS ix_holdings_account_id ON holdings(account_id);
    CREATE TABLE IF NOT EXISTS net_worth_snapshots (
      id INTEGER PRIMARY KEY,
      date TEXT NOT NULL UNIQUE,
      total_assets REAL NOT NULL DEFAULT 0,
      total_liabilities REAL NOT NULL DEFAULT 0,
      net_worth REAL NOT NULL DEFAULT 0,
      created_at TEXT
    );
    CREATE INDEX IF NOT EXISTS ix_snapshots_date ON net_worth_snapshots(date);
    CREATE TABLE IF NOT EXISTS manual_assets (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      side TEXT NOT NULL DEFAULT 'asset',
      type TEXT NOT NULL,
      current_value REAL NOT NULL DEFAULT 0,
      value_as_of TEXT,
      notes TEXT,
      plaid_mortgage_account_id INTEGER,
      updated_at TEXT
    );
    CREATE TABLE IF NOT EXISTS budgets (
      id INTEGER PRIMARY KEY,
      month INTEGER NOT NULL,
      year INTEGER NOT NULL,
      total_limit REAL,
      updated_at TEXT
    );
    CREATE TABLE IF NOT EXISTS budget_categories (
      id INTEGER PRIMARY KEY,
      budget_id INTEGER NOT NULL,
      category TEXT NOT NULL,
      limit_amount REAL NOT NULL
    );
    CREATE INDEX IF NOT EXISTS ix_budget_categories_budget_id
      ON budget_categories(budget_id);
    CREATE TABLE IF NOT EXISTS upcoming_bills (
      id TEXT PRIMARY KEY,
      account_id INTEGER NOT NULL,
      account_name TEXT NOT NULL,
      kind TEXT NOT NULL,
      due_date TEXT NOT NULL,
      days_until INTEGER NOT NULL,
      amount REAL,
      minimum REAL,
      note TEXT
    );
  `;

async function migrate(db: SQLite.SQLiteDatabase): Promise<void> {
  // Tracking schema version explicitly (rather than relying on PRAGMA
  // user_version) keeps it inspectable from the Settings screen.
  await db.execAsync(SCHEMA_SQL);

  const row = await db.getFirstAsync<{ value: string }>(
    'SELECT value FROM meta WHERE key = ?',
    ['schema_version'],
  );
  const installed = row ? parseInt(row.value, 10) : 0;
  if (installed !== SCHEMA_VERSION) {
    // Future migrations land here. For v1, force a re-pull on a
    // schema bump rather than hand-writing migration SQL — phone
    // mirrors are disposable, the source of truth is the laptop.
    if (installed !== 0) {
      // DROP and re-create every mirrored table — the SCHEMA_VERSION bump
      // means the shape changed. (This used to DELETE rows only, which
      // kept the OLD table definition: CREATE TABLE IF NOT EXISTS is a
      // no-op on an existing table, so a bump that added a COLUMN — v6's
      // is_refund — left the phone with the new INSERT and the old
      // table, and every sync failed with "has no column named …".)
      await db.execAsync(
        MIRROR_TABLES.map((t) => `DROP TABLE IF EXISTS ${t};`).join('\n'),
      );
      await db.execAsync(SCHEMA_SQL);
      // Also clear the sync cursor so the next sync does a full pull
      // against the now-empty tables. Without this, the incremental
      // cursor would point past most history and near-nothing would
      // be returned on the first post-migration sync.
      // Lazy import avoids a circular dependency: sqlite ← queries ← ...
      // sync/storage only touches SecureStore and has no DB imports.
      const { saveCursor } = await import('../sync/storage');
      await saveCursor('');
    }
    await db.runAsync(
      'INSERT OR REPLACE INTO meta(key, value) VALUES(?, ?)',
      ['schema_version', String(SCHEMA_VERSION)],
    );
  }

  // Belt and braces: a phone that recorded v6 during a launch where the
  // INSERT then failed has the version row but not the column. Check the
  // actual table shape every launch and patch it in place — cheap, and it
  // means a bad bump can never wedge the app until reinstall.
  await ensureColumn(db, 'transactions', 'is_refund', 'INTEGER NOT NULL DEFAULT 0');
  // v7: closed-account status.
  await ensureColumn(db, 'accounts', 'status', "TEXT NOT NULL DEFAULT 'active'");
  await ensureColumn(db, 'accounts', 'closed_at', 'TEXT');
}

async function ensureColumn(
  db: SQLite.SQLiteDatabase,
  table: string,
  column: string,
  definition: string,
): Promise<void> {
  const cols = await db.getAllAsync<{ name: string }>(`PRAGMA table_info(${table})`);
  if (!cols.some((c) => c.name === column)) {
    await db.execAsync(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition};`);
  }
}

/**
 * Read a value from the meta key/value table. Returns null when the
 * key is absent. Used for small scalars that must survive cold launch
 * (schema version, last-synced timestamp).
 */
export async function getMeta(key: string): Promise<string | null> {
  const db = await getDb();
  const row = await db.getFirstAsync<{ value: string }>(
    'SELECT value FROM meta WHERE key = ?',
    [key],
  );
  return row ? row.value : null;
}

/** Upsert a value into the meta key/value table. */
export async function setMeta(key: string, value: string): Promise<void> {
  const db = await getDb();
  await db.runAsync(
    'INSERT OR REPLACE INTO meta(key, value) VALUES(?, ?)',
    [key, value],
  );
}

/** Wipe finance data. Used by /api/mobile/sync `full=true` path
 *  and the "Resync from scratch" button. */
export async function resetMirror(): Promise<void> {
  // First, and in memory only, so that a failing database can't keep them.
  forgetChat();
  forgetViews();
  const { clearTrading } = await import('../trading/store');
  clearTrading();
  const db = await getDb();
  await db.execAsync(`
    DELETE FROM accounts;
    DELETE FROM transactions;
    DELETE FROM securities;
    DELETE FROM holdings;
    DELETE FROM net_worth_snapshots;
    DELETE FROM manual_assets;
    DELETE FROM budgets;
    DELETE FROM budget_categories;
    DELETE FROM upcoming_bills;
    DELETE FROM meta WHERE key LIKE 'doc%';
  `);
  // The laptop's documents: the rows above, and their copy in memory.
  const { forgetDocs } = await import('../docs/store');
  forgetDocs();
  // Bump the data version so any UI subscribed to the mirror re-queries
  // and clears immediately, rather than stranding pre-wipe rows on
  // screen if the follow-up sync fails or is slow to land.
  // Lazy import avoids a circular dependency: sqlite ← manager ← sqlite.
  const { useSyncStore } = await import('../sync/manager');
  useSyncStore.getState().bumpVersion();
}

export async function applySync(
  accounts: AccountWire[],
  transactions: TransactionWire[],
  isFull: boolean,
  extra: {
    securities?: SecurityWire[];
    holdings?: HoldingWire[];
    netWorthSnapshots?: NetWorthSnapshotWire[];
    manualAssets?: ManualAssetWire[];
    budgets?: BudgetWire[];
    upcomingBills?: UpcomingBillWire[];
  } = {},
): Promise<void> {
  const db = await getDb();
  await db.withTransactionAsync(async () => {
    if (isFull) {
      // The backend told us this was a full sync — wipe before insert
      // so deletions on the laptop side propagate. Otherwise an
      // incremental sync that returns no rows for a category that
      // got merged on the laptop would leave stale rows here forever.
      // The response carries a year of net worth snapshots.
      await db.execAsync(`
        DELETE FROM accounts;
        DELETE FROM transactions;
        DELETE FROM securities;
        DELETE FROM holdings;
        DELETE FROM manual_assets;
      `);
      if (extra.netWorthSnapshots?.length) await db.execAsync('DELETE FROM net_worth_snapshots;');
    }

    // Batch upserts using prepareAsync/executeAsync/finalizeAsync.
    // Preparing once per table avoids re-parsing the SQL on every bridge
    // round-trip — critical for initial syncs with hundreds of rows.

    if (accounts.length > 0) {
      const stmt = await db.prepareAsync(
        `INSERT OR REPLACE INTO accounts
         (id, name, custom_name, type, subtype, institution_name, mask,
          current_balance, available_balance, currency, updated_at,
          status, closed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      try {
        for (const a of accounts) {
          await stmt.executeAsync([
            a.id,
            a.name,
            a.custom_name,
            a.type,
            a.subtype,
            a.institution_name,
            a.mask,
            a.current_balance,
            a.available_balance,
            a.currency,
            a.updated_at,
            a.status || 'active',
            a.closed_at ?? null,
          ]);
        }
      } finally {
        await stmt.finalizeAsync();
      }
    }

    if (transactions.length > 0) {
      const stmt = await db.prepareAsync(
        `INSERT OR REPLACE INTO transactions
         (id, account_id, name, merchant_name, amount, date, pending,
          category, custom_category, is_transfer, is_refund, notes, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      try {
        for (const t of transactions) {
          await stmt.executeAsync([
            t.id,
            t.account_id,
            t.name,
            t.merchant_name,
            t.amount,
            t.date,
            t.pending ? 1 : 0,
            t.category,
            t.custom_category,
            t.is_transfer ? 1 : 0,
            t.is_refund ? 1 : 0,
            t.notes,
            t.updated_at,
          ]);
        }
      } finally {
        await stmt.finalizeAsync();
      }
    }

    const securities = extra.securities ?? [];
    if (securities.length > 0) {
      const stmt = await db.prepareAsync(
        `INSERT OR REPLACE INTO securities
         (plaid_security_id, ticker_symbol, name, type,
          close_price, close_price_as_of, is_cash_equivalent, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      try {
        for (const s of securities) {
          await stmt.executeAsync([
            s.plaid_security_id,
            s.ticker_symbol,
            s.name,
            s.type,
            s.close_price,
            s.close_price_as_of,
            s.is_cash_equivalent ? 1 : 0,
            s.updated_at,
          ]);
        }
      } finally {
        await stmt.finalizeAsync();
      }
    }

    const holdings = extra.holdings ?? [];
    if (holdings.length > 0) {
      const stmt = await db.prepareAsync(
        `INSERT OR REPLACE INTO holdings
         (id, account_id, plaid_security_id, quantity,
          institution_price, institution_value, cost_basis,
          iso_currency_code, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      try {
        for (const h of holdings) {
          await stmt.executeAsync([
            h.id,
            h.account_id,
            h.plaid_security_id,
            h.quantity,
            h.institution_price,
            h.institution_value,
            h.cost_basis,
            h.iso_currency_code,
            h.updated_at,
          ]);
        }
      } finally {
        await stmt.finalizeAsync();
      }
    }

    const netWorthSnapshots = extra.netWorthSnapshots ?? [];
    if (netWorthSnapshots.length > 0) {
      const stmt = await db.prepareAsync(
        `INSERT OR REPLACE INTO net_worth_snapshots
         (id, date, total_assets, total_liabilities, net_worth, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      );
      try {
        for (const n of netWorthSnapshots) {
          await stmt.executeAsync([
            n.id,
            n.date,
            n.total_assets,
            n.total_liabilities,
            n.net_worth,
            n.created_at,
          ]);
        }
      } finally {
        await stmt.finalizeAsync();
      }
    }

    // Budgets: the server sends the COMPLETE set on every schema-v3
    // sync (undefined means an older server that doesn't know about
    // budgets — leave whatever we have). Wipe + reinsert so a budget
    // or category deleted on the laptop disappears here too.
    if (extra.budgets !== undefined) {
      await db.execAsync('DELETE FROM budgets; DELETE FROM budget_categories;');
      if (extra.budgets.length > 0) {
        const bStmt = await db.prepareAsync(
          `INSERT OR REPLACE INTO budgets (id, month, year, total_limit, updated_at)
           VALUES (?, ?, ?, ?, ?)`,
        );
        const cStmt = await db.prepareAsync(
          `INSERT OR REPLACE INTO budget_categories (id, budget_id, category, limit_amount)
           VALUES (?, ?, ?, ?)`,
        );
        try {
          for (const b of extra.budgets) {
            await bStmt.executeAsync([b.id, b.month, b.year, b.total_limit, b.updated_at]);
            for (const c of b.categories) {
              await cStmt.executeAsync([c.id, c.budget_id, c.category, c.limit_amount]);
            }
          }
        } finally {
          await bStmt.finalizeAsync();
          await cStmt.finalizeAsync();
        }
      }
    }

    // Upcoming bills: same complete-set contract as budgets — undefined
    // means an older backend; wipe + reinsert otherwise so a paid-off
    // bill disappears from the phone too.
    if (extra.upcomingBills !== undefined) {
      await db.execAsync('DELETE FROM upcoming_bills;');
      if (extra.upcomingBills.length > 0) {
        const stmt = await db.prepareAsync(
          `INSERT OR REPLACE INTO upcoming_bills
           (id, account_id, account_name, kind, due_date, days_until, amount, minimum, note)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        try {
          for (const b of extra.upcomingBills) {
            await stmt.executeAsync([
              b.id,
              b.account_id,
              b.account_name,
              b.kind,
              b.due_date,
              b.days_until,
              b.amount,
              b.minimum,
              b.note,
            ]);
          }
        } finally {
          await stmt.finalizeAsync();
        }
      }
    }

    const manualAssets = extra.manualAssets ?? [];
    if (manualAssets.length > 0) {
      const stmt = await db.prepareAsync(
        `INSERT OR REPLACE INTO manual_assets
         (id, name, side, type, current_value, value_as_of, notes,
          plaid_mortgage_account_id, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      try {
        for (const m of manualAssets) {
          await stmt.executeAsync([
            m.id,
            m.name,
            m.side,
            m.type,
            m.current_value,
            m.value_as_of,
            m.notes,
            m.plaid_mortgage_account_id,
            m.updated_at,
          ]);
        }
      } finally {
        await stmt.finalizeAsync();
      }
    }
  });
}
