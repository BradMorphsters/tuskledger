/**
 * Run a read against the mirror and re-run it when `deps` change.
 *
 * The previous result stays up until the next one lands: reads take
 * milliseconds, and going back to a skeleton for that long would flicker.
 * A slow answer to an old question is dropped.
 */
import { type DependencyList, useEffect, useState } from 'react';

export interface LocalQuery<T> {
  /** undefined until the first result. */
  data: T | undefined;
  failed: boolean;
}

export function useLocalQuery<T>(read: () => Promise<T>, deps: DependencyList): LocalQuery<T> {
  const [state, setState] = useState<LocalQuery<T>>({ data: undefined, failed: false });
  useEffect(() => {
    let stale = false;
    read().then(
      (data) => {
        if (!stale) setState({ data, failed: false });
      },
      () => {
        if (!stale) setState((s) => ({ ...s, failed: true }));
      },
    );
    return () => {
      stale = true;
    };
    // `read` closes over `deps`, which is what decides a re-run.
  }, deps);
  return state;
}
