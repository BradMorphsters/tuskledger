/**
 * Background refresh: iOS wakes the app now and then to sync, so the alerts
 * and the widget don't wait for the app to be opened.
 *
 * iOS decides when, from how the phone is used, and mostly overnight on a
 * charger; INTERVAL_MINUTES is only the least time between two runs. Away
 * from home the laptop can't be reached and the run ends quietly. The owner's
 * switch for this is iOS Settings > Tusk Ledger > Background App Refresh.
 *
 * defineRefreshTask() must run while the bundle loads (index.ts): on a
 * background launch iOS asks for the task before any screen exists.
 * Everything here is a no-op in a build without the native modules, which
 * are probed first for the reason given in haptics.ts.
 */
import { requireOptionalNativeModule } from 'expo';
import { runAlertsAfterSync } from '../alerts/scheduler';
import { publishSnapshot } from '../widget/snapshot';
import { rediscoverIfNeeded } from './discover';
import { syncNow } from './manager';
import { loadPairedHost, loadToken } from './storage';

const TASK = 'tuskledger-refresh';
const INTERVAL_MINUTES = 3 * 60;

function native() {
  if (!requireOptionalNativeModule('ExpoBackgroundTask') || !requireOptionalNativeModule('ExpoTaskManager')) {
    return null;
  }
  return {
    background: require('expo-background-task') as typeof import('expo-background-task'),
    tasks: require('expo-task-manager') as typeof import('expo-task-manager'),
  };
}

async function refresh(): Promise<void> {
  const [host, token] = await Promise.all([loadPairedHost(), loadToken()]);
  if (!host || !token) return;
  await rediscoverIfNeeded().catch(() => {});
  await syncNow();
  // syncNow starts these without waiting. iOS suspends the app as soon as
  // this returns, so wait for them. The alerts are queued and remember what
  // they announced, so a second pass says nothing twice.
  await Promise.all([publishSnapshot(), runAlertsAfterSync()]);
}

export function defineRefreshTask(): void {
  try {
    const n = native();
    if (!n) return;
    const { Success, Failed } = n.background.BackgroundTaskResult;
    n.tasks.defineTask(TASK, () => refresh().then(() => Success, () => Failed));
  } catch (e) {
    if (__DEV__) console.warn('[background] define failed:', e);
  }
}

/** Ask iOS for refreshes while paired, and stop when not. Never throws. */
export async function setBackgroundRefresh(on: boolean): Promise<void> {
  try {
    const n = native();
    if (!n || (await n.tasks.isTaskRegisteredAsync(TASK)) === on) return;
    if (on) await n.background.registerTaskAsync(TASK, { minimumInterval: INTERVAL_MINUTES });
    else await n.background.unregisterTaskAsync(TASK);
  } catch (e) {
    if (__DEV__) console.warn('[background] register failed:', e);
  }
}
