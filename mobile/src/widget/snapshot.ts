/**
 * Widget snapshot — the small precomputed payload the iOS home-screen
 * widget reads on every render.
 *
 * The widget extension runs in its own process and can't reach into
 * the React Native runtime or the SQLite mirror directly. So every
 * time the phone finishes a sync, we:
 *
 *   1. compute a flat JSON snapshot from local SQLite (cheap, ~ms),
 *   2. write it to UserDefaults inside the shared App Group container
 *      via the `widget-bridge` native module, and
 *   3. tell WidgetKit to reload all timelines so the widget picks the
 *      new snapshot up immediately.
 *
 * With nothing in the container (fresh install, never paired) the widget
 * asks to open the app. Its made-up sample is for the widget gallery only.
 *
 * The shape here MUST match the `WidgetSnapshot` Codable struct on
 * the Swift side (mobile/targets/widget/Snapshot.swift). Keep them
 * in sync — adding a field on one side without the other will not
 * crash but the new field will silently fail to render.
 */
import { type AccountRow, currentMonthSummary, listAccounts, netWorth, upcomingBills } from '../db/queries';
import { billIsSettled, billPayment } from '../docs/logic';
import { hydrateDocs, useDocsStore } from '../docs/store';
import { billIsOwed } from '../home/attention';
import { useInsightsStore } from '../insights/store';
import { hydratePrivacy, usePrivacyStore } from '../privacy/store';
// Relative import: the native side of this local Expo module is autolinked
// from modules/, but Metro can't resolve the bare 'widget-bridge' name
// without a node_modules entry — so import the JS entry directly.
import * as WidgetBridge from '../../modules/widget-bridge/src/index';

export interface CashAccountSnapshot {
  id: number;
  displayName: string;
  institutionName: string | null;
  mask: string | null;
  balance: number;
}

export interface SafeToSpendSnapshot {
  /** Laptop-computed safe-to-spend (checking − bills − usual spending). */
  amount: number;
  /** YYYY-MM-DD of the next projected paycheck (or 1st-of-month fallback). */
  nextPaycheckDate: string;
  daysUntilPaycheck: number;
  /** 'recurring_income' | 'month_end_fallback' — the widget hedges the label on fallback. */
  source: string;
}

export interface NextBillSnapshot {
  name: string;
  /** YYYY-MM-DD. The widget works out "tomorrow" itself, as it outlives today. */
  dueDate: string;
  amount: number | null;
}

export interface WidgetSnapshot {
  /** ISO timestamp of when this snapshot was generated. */
  updatedAt: string;
  /**
   * Present once the phone has fetched /api/mobile/insights at least once.
   * Optional so a widget built against this shape still decodes snapshots
   * written by an older app (Swift side declares it Optional too).
   */
  safeToSpend?: SafeToSpendSnapshot | null;
  netCashMtd: {
    income: number;
    spending: number;
    net: number;
    transactionCount: number;
  };
  /** Depository accounts sorted by current_balance descending. */
  cashAccounts: CashAccountSnapshot[];
  /** Assets less debts, as on Home. */
  netWorth: number;
  /** The next bill with something left to pay, if one is known. */
  nextBill: NextBillSnapshot | null;
  /** Sum of cashAccounts[].balance — precomputed so the widget doesn't iterate. */
  totalCash: number;
}

/**
 * "Cash" matches the dashboard's depository bucket (checking +
 * savings + money market + CD). The web `CashBalances` tile is
 * checking-only because its job is bill-bounce alerts; the widget
 * is broader because a glance at the lock screen wants total liquid
 * cash across all banking accounts, not just one subtype.
 */
function isCashAccount(a: AccountRow): boolean {
  return (a.type || '').toLowerCase() === 'depository';
}

export async function buildSnapshot(): Promise<WidgetSnapshot> {
  const [allAccounts, summary, worth, bills] = await Promise.all([
    listAccounts(),
    currentMonthSummary(),
    netWorth(),
    upcomingBills(20),
    hydrateDocs(),
  ]);
  const paid = useDocsStore.getState().docs.bills?.data ?? null;
  const next = bills.find((b) => b.days_until >= 0 && billIsOwed(b) && !billIsSettled(billPayment(paid, b)));

  const cashAccounts: CashAccountSnapshot[] = allAccounts
    .filter(isCashAccount)
    .map((a) => ({
      id: a.id,
      displayName: a.custom_name || a.name,
      institutionName: a.institution_name,
      mask: a.mask,
      balance: a.current_balance ?? 0,
    }))
    .sort((x, y) => y.balance - x.balance);

  const totalCash = cashAccounts.reduce((s, a) => s + a.balance, 0);

  const sts = useInsightsStore.getState().insights?.safe_to_spend ?? null;
  const safeToSpend: SafeToSpendSnapshot | null = sts
    ? {
        amount: sts.safe_to_spend,
        nextPaycheckDate: sts.next_paycheck_date,
        daysUntilPaycheck: sts.days_until_paycheck,
        source: sts.next_paycheck_source,
      }
    : null;

  return {
    updatedAt: new Date().toISOString(),
    safeToSpend,
    netCashMtd: summary,
    cashAccounts,
    netWorth: worth.net,
    nextBill: next ? { name: next.account_name, dueDate: next.due_date, amount: next.amount } : null,
    totalCash,
  };
}

/**
 * Written instead while "Hide amounts" is on: no figures and no accounts.
 * Zeros would read as real balances, so the fields are left out, and the
 * widget says "Amounts hidden" and when this was written. Keep in step with
 * `WidgetContent` in mobile/targets/widget/Snapshot.swift.
 */
export interface HiddenWidgetSnapshot {
  updatedAt: string;
  amountsHidden: true;
}

export function hiddenSnapshot(): HiddenWidgetSnapshot {
  return { updatedAt: new Date().toISOString(), amountsHidden: true };
}

/**
 * Persist the latest snapshot to the App Group container and reload
 * widget timelines. Best-effort: any failure is swallowed so the
 * sync never fails because the widget couldn't refresh.
 *
 * Common failure modes that are fine to ignore here:
 *   - Running in Expo Go (the widget-bridge native module isn't
 *     present, so requireNativeModule throws on first use).
 *   - App Group entitlement missing (only happens during initial
 *     bring-up before the first signed dev build).
 */
export async function publishSnapshot(): Promise<void> {
  try {
    await hydratePrivacy();
    const hidden = () => usePrivacyStore.getState().hideAmounts;
    const full = hidden() ? null : await buildSnapshot();
    // Asked again: the setting can change while the figures are being read.
    const snapshot = full && !hidden() ? full : hiddenSnapshot();
    await WidgetBridge.writeSnapshot(JSON.stringify(snapshot));
    await WidgetBridge.reloadAll();
  } catch (e) {
    // Non-critical — surface to console but never to the user
    if (__DEV__) console.warn('[widget] publishSnapshot failed:', e);
  }
}

/**
 * Clear the App Group snapshot so the home-screen widget stops showing
 * real balances after an unpair or a 401 token-revoke wipe. Without
 * this the widget keeps rendering the last-published snapshot — real
 * cash totals — indefinitely, because the snapshot is only ever
 * overwritten on a *successful* sync (which no longer happens once
 * we're unpaired).
 *
 * Writing an empty string makes the widget ask to open the app (same path
 * as a fresh, never-paired install). Best-effort:
 * any failure is swallowed for the same reasons publishSnapshot swallows.
 */
export async function clearSnapshot(): Promise<void> {
  try {
    await WidgetBridge.writeSnapshot('');
    await WidgetBridge.reloadAll();
  } catch (e) {
    if (__DEV__) console.warn('[widget] clearSnapshot failed:', e);
  }
}
