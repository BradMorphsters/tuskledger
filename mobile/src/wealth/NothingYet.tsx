/** Empty state for the wealth screens: first sync, nothing synced, or a failed read. */
import EmptyState from '../components/EmptyState';
import { useSyncStore } from '../sync/manager';

export default function NothingYet({ what, failed }: { what: string; failed?: boolean }) {
  const syncing = useSyncStore((s) => s.status === 'syncing');
  if (failed) {
    return (
      <EmptyState title="Couldn't read your data" message="Pull down to sync and try again." />
    );
  }
  if (syncing) {
    return (
      <EmptyState title="Sync in progress" message={`Your ${what} will appear here shortly.`} />
    );
  }
  return (
    <EmptyState
      title={`No ${what} yet`}
      message={`Connect ${what} in Tusk Ledger on your laptop, then pull down to sync.`}
    />
  );
}
