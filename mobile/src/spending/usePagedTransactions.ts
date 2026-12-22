/**
 * Filtered transactions, a page at a time, plus the count and net of
 * everything that matches. All filtering happens in SQL.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { TransactionRow } from '../db/queries';
import { transactionsPage, transactionsSummary } from '../db/spendingQueries';
import { useSyncStore } from '../sync/manager';
import { buildWhere, groupByDay, type DaySection, type FilterSummary, type TxnFilters } from './filters';

const PAGE_SIZE = 60;

export type TxSection = DaySection<TransactionRow>;

export interface PagedTransactions {
  sections: TxSection[];
  /** null until the first read finishes. */
  summary: FilterSummary | null;
  /** Identifies the filters behind `sections`. */
  shownKey: string;
  failed: boolean;
  loadMore(): void;
}

export function usePagedTransactions(filters: TxnFilters, today: string): PagedTransactions {
  const dataVersion = useSyncStore((s) => s.dataVersion);
  const [rows, setRows] = useState<TransactionRow[]>([]);
  const [complete, setComplete] = useState(false);
  const [summary, setSummary] = useState<FilterSummary | null>(null);
  const [shownKey, setShownKey] = useState('');
  const [failed, setFailed] = useState(false);

  // Equal filters give an equal key, however the object was rebuilt.
  const key = JSON.stringify(buildWhere(filters, today));
  const query = useMemo(() => ({ filters, today }), [key]);

  // Each (re)load is a run; pages that belong to an earlier one are dropped.
  const run = useRef(0);
  const busy = useRef(false);
  const loaded = useRef({ key: '', count: 0 });

  useEffect(() => {
    const id = ++run.current;
    busy.current = true;
    // A sync landing while the user is far down the list must not send
    // them back to the first page.
    const limit = Math.max(PAGE_SIZE, loaded.current.key === key ? loaded.current.count : 0);
    Promise.all([
      transactionsPage(query.filters, query.today, limit, 0),
      transactionsSummary(query.filters, query.today),
    ]).then(
      ([page, sum]) => {
        if (id !== run.current) return;
        loaded.current = { key, count: page.length };
        busy.current = false;
        setRows(page);
        setComplete(page.length < limit);
        setSummary(sum);
        setShownKey(key);
        setFailed(false);
      },
      () => {
        if (id !== run.current) return;
        busy.current = false;
        setFailed(true);
      },
    );
    return () => {
      run.current++;
    };
  }, [query, key, dataVersion]);

  const loadMore = useCallback(() => {
    if (busy.current || complete || loaded.current.key !== key) return;
    busy.current = true;
    const id = run.current;
    transactionsPage(query.filters, query.today, PAGE_SIZE, loaded.current.count).then(
      (page) => {
        if (id !== run.current) return;
        loaded.current.count += page.length;
        busy.current = false;
        setRows((prev) => [...prev, ...page]);
        setComplete(page.length < PAGE_SIZE);
      },
      () => {
        // Scrolling again retries.
        if (id === run.current) busy.current = false;
      },
    );
  }, [query, key, complete]);

  const sections = useMemo(() => groupByDay(rows, complete), [rows, complete]);
  return { sections, summary, shownKey, failed, loadMore };
}
