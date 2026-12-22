/**
 * Runs a read against the local mirror and repeats it when a sync lands.
 * The previous result stays on screen meanwhile, so skeletons only ever
 * show on the first load. Pass a module-level function: a new function
 * identity re-runs the read.
 */
import { useEffect, useState } from 'react';
import { useSyncStore } from '../sync/manager';

export interface MirrorState<T> {
  data: T | null;
  /** The first read failed, so there is nothing to show. */
  failed: boolean;
}

export function useMirror<T>(read: () => Promise<T>): MirrorState<T> {
  const dataVersion = useSyncStore((s) => s.dataVersion);
  const [state, setState] = useState<MirrorState<T>>({ data: null, failed: false });
  useEffect(() => {
    let cancelled = false;
    read().then(
      (data) => {
        if (!cancelled) setState({ data, failed: false });
      },
      (e) => {
        if (__DEV__) console.warn('[wealth] read failed:', e);
        if (!cancelled) setState((s) => ({ data: s.data, failed: s.data == null }));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [read, dataVersion]);
  return state;
}
