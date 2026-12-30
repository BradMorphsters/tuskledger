/**
 * Alert scheduler — runs after every successful sync.
 *
 *   1. Is the user opted in? (Settings → Alerts; off by default, stored
 *      in the SQLite meta table so it survives cold launches.)
 *   2. Gather inputs from the mirror + cached insights.
 *   3. buildAlerts() → dedupeAlerts() against the persisted fired-key
 *      ledger so each event notifies once.
 *   4. Present the fresh ones as local notifications, capped per run so
 *      a first sync after a long gap doesn't dump a dozen banners.
 *
 * Everything is best-effort: any failure is swallowed (sync must never
 * fail because a notification couldn't be shown).
 */
import { getMeta, setMeta } from '../db/sqlite';
import { billPayment } from '../docs/logic';
import { hydrateDocs, refreshDocs, useDocsStore } from '../docs/store';
import { budgetProgress, spendingPace, upcomingBills } from '../db/queries';
import { useInsightsStore } from '../insights/store';
import { hydratePrivacy, usePrivacyStore } from '../privacy/store';
import { presentNow } from './notify';
import { refreshTrading, useTradingStore, waitingNow } from '../trading/store';
import { buildAlerts, dedupeAlerts, orderAlerts, type Alert, type AlertInputs } from './rules';

const META_ENABLED = 'alerts_enabled';
const META_ORDERS = 'order_alerts_enabled';
const META_FIRED = 'alerts_fired_v1';
const MAX_PER_RUN = 4;
/** How long to hold the alerts for fresh payment news. */
const DOCS_WAIT_MS = 10_000;

export async function alertsEnabled(): Promise<boolean> {
  try {
    return (await getMeta(META_ENABLED)) === 'on';
  } catch {
    return false;
  }
}

export async function setAlertsEnabled(on: boolean): Promise<void> {
  await setMeta(META_ENABLED, on ? 'on' : 'off');
}

/** Orders have their own switch: someone who approves by phone wants these
 *  even with the bill and budget ones off. Allowing the phone turns it on. */
export async function orderAlertsEnabled(): Promise<boolean> {
  try {
    return (await getMeta(META_ORDERS)) === 'on';
  } catch {
    return false;
  }
}

export async function setOrderAlertsEnabled(on: boolean): Promise<void> {
  await setMeta(META_ORDERS, on ? 'on' : 'off');
}

function localToday(now = new Date()): { today: string; weekday: number } {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return { today: `${y}-${m}-${d}`, weekday: now.getDay() };
}

async function loadFired(): Promise<Record<string, string>> {
  try {
    const raw = await getMeta(META_FIRED);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, string>) : {};
  } catch {
    return {};
  }
}

/** Assemble rule inputs from the mirror and the cached insights. */
export async function collectAlertInputs(now = new Date()): Promise<AlertInputs> {
  const { today, weekday } = localToday(now);
  const [bills, budget, pace] = await Promise.all([upcomingBills(20), budgetProgress(), spendingPace()]);
  await hydrateDocs();
  const paid = useDocsStore.getState().docs.bills?.data ?? null;
  const insights = useInsightsStore.getState().insights;
  const digest = insights?.weekly_digest ?? null;
  return {
    today,
    weekday,
    bills: bills.map((b) => ({
      id: b.id,
      account_name: b.account_name,
      kind: b.kind,
      due_date: b.due_date,
      days_until: b.days_until,
      amount: b.amount,
      payment: billPayment(paid, b),
    })),
    budget: budget
      ? {
          month: budget.month,
          year: budget.year,
          rows: budget.rows.map((r) => ({
            category: r.category,
            limit_amount: r.limit_amount,
            spent: r.spent,
          })),
        }
      : null,
    pace,
    largeTransactions: digest?.notable.large_transactions ?? [],
    priceHikes: digest?.notable.price_hikes ?? [],
    digestWeekEnd: digest?.week_end ?? null,
  };
}

/**
 * Evaluate rules and present anything new. Returns the alerts actually
 * presented (useful for a Settings "test" row and for debugging).
 */
export function runAlertsAfterSync(): Promise<Alert[]> {
  // One at a time: two syncs waiting for the same documents would both read
  // the ledger before either wrote it, and announce everything twice.
  const run = tail.then(evaluate);
  tail = run;
  return run;
}

let tail: Promise<unknown> = Promise.resolve();

/** Never rejects, so the queue above can't get stuck. */
async function evaluate(): Promise<Alert[]> {
  try {
    const shown: Alert[] = [];
    if (await orderAlertsEnabled()) {
      // First, and without waiting for documents: these run out.
      await refreshTrading();
      await hydratePrivacy();
      const orders = waitingNow(useTradingStore.getState());
      shown.push(...(await announce(orderAlerts(orders, usePrivacyStore.getState().hideAmounts))));
    }
    if (!(await alertsEnabled())) return shown;
    // Joins the fetch this sync started, so a bill paid today isn't
    // announced as due. Never throws; without an answer in time the old
    // copy stands.
    await Promise.race([refreshDocs(), new Promise((r) => setTimeout(r, DOCS_WAIT_MS))]);
    const inputs = await collectAlertInputs();
    // Read last, so a setting changed during the wait counts. A setting that
    // can't be read counts as hidden.
    await hydratePrivacy();
    const { hideAmounts } = usePrivacyStore.getState();
    shown.push(...(await announce(buildAlerts(inputs, hideAmounts))));
    return shown;
  } catch (e) {
    if (__DEV__) console.warn('[alerts] run failed:', e);
    return [];
  }
}

/** Show the ones not shown before. */
async function announce(candidates: Alert[]): Promise<Alert[]> {
  if (candidates.length === 0) return [];
  const { fresh, fired } = dedupeAlerts(candidates, await loadFired(), localToday().today);
  // Persist the ledger BEFORE presenting so a crash mid-loop can't
  // re-fire the same batch next sync.
  await setMeta(META_FIRED, JSON.stringify(fired));
  const { hideAmounts } = usePrivacyStore.getState();
  const shown: Alert[] = [];
  for (const a of fresh.slice(0, MAX_PER_RUN)) {
    // Some keys contain an amount, so they stay on this side when hidden.
    const data = hideAmounts ? { kind: a.kind } : { kind: a.kind, key: a.key };
    if (await presentNow(a.title, a.body, data)) shown.push(a);
  }
  return shown;
}

/** Forget the fired-key ledger (unpair / resync from scratch). */
export async function clearAlertLedger(): Promise<void> {
  try {
    await setMeta(META_FIRED, '');
  } catch {
    // ignore
  }
}
