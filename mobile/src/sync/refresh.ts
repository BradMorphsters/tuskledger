/**
 * Pull-to-refresh: a sync that ends with a haptic, success or warning.
 *
 * The haptic fires when the spinner stops (status leaves 'syncing'), not
 * when syncNow() resolves: that also waits for the insights request.
 */
import { refreshDocs, wantFreshDocs } from '../docs/store';
import { haptic } from '../haptics';
import { syncNow, useSyncStore } from './manager';

export function refreshWithHaptic(): void {
  let reported = false;
  const report = () => {
    if (reported) return;
    reported = true;
    unsubscribe();
    if (useSyncStore.getState().status === 'idle') haptic.success();
    else haptic.warning();
  };
  const unsubscribe = useSyncStore.subscribe((s, prev) => {
    if (prev.status === 'syncing' && s.status !== 'syncing') report();
  });
  // Covers a sync that never entered 'syncing' (unpaired) or was already
  // past it when this one joined.
  wantFreshDocs();
  syncNow()
    .then(report, report)
    // Joined a sync that was already past the documents: fetch them now.
    .then(() => (useSyncStore.getState().status === 'idle' ? refreshDocs() : undefined));
}
