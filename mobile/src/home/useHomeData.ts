/**
 * Home's data. Re-reads the mirror when a sync lands or the calendar day
 * has changed on return to the app; what is on screen stays until the new
 * read is complete, so only the very first load has nothing to show.
 *
 * Whether a bill was paid comes from the laptop's `bills` document, which
 * arrives on its own schedule, so it is joined to the mirrored bills here.
 */
import { useEffect, useMemo, useState } from 'react';
import { AppState } from 'react-native';
import { loadHome, type HomeData } from '../db/homeQueries';
import { billPayment } from '../docs/logic';
import { useDoc } from '../docs/store';
import { useSyncStore } from '../sync/manager';
import { isoDay } from './attention';

export function useHomeData(): { data: HomeData | null; failed: boolean } {
  const dataVersion = useSyncStore((s) => s.dataVersion);
  const [day, setDay] = useState(() => isoDay(new Date()));
  const [data, setData] = useState<HomeData | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const sub = AppState.addEventListener('change', (s) => {
      if (s === 'active') setDay(isoDay(new Date()));
    });
    return () => sub.remove();
  }, []);

  useEffect(() => {
    let cancelled = false;
    loadHome()
      .then((d) => {
        if (cancelled) return;
        setData(d);
        setFailed(false);
      })
      .catch((e) => {
        if (__DEV__) console.warn('[home] load failed:', e);
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [dataVersion, day]);

  const paid = useDoc('bills').data;
  const joined = useMemo(
    () => data && { ...data, bills: data.bills.map((b) => ({ ...b, payment: billPayment(paid, b) })) },
    [data, paid],
  );

  return { data: joined, failed };
}
