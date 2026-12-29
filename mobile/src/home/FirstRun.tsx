/** Stands in for the whole feed while the mirror has nothing in it. */
import EmptyState from '../components/EmptyState';
import { useSyncStore } from '../sync/manager';

export default function FirstRun({ failed }: { failed: boolean }) {
  const syncing = useSyncStore((s) => s.status === 'syncing');
  if (failed) {
    return (
      <EmptyState
        title="Couldn't open your data"
        message="Pull down to try again. If it keeps happening, use Resync from scratch in Settings."
      />
    );
  }
  return syncing ? (
    <EmptyState title="Getting your finances" message="The first sync can take a minute. This fills in as it arrives." />
  ) : (
    <EmptyState
      title="Nothing here yet"
      message="Pull down to sync with your laptop. Both need to be on the same Wi-Fi, or on Tailscale."
    />
  );
}
