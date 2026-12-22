/**
 * Transactions — search as you type, one Filters sheet, removable chips
 * for what's active, a running count and net, and an endless list grouped
 * by day. Limiting it to a single account also shows that account's
 * header. All filtering is SQL against the local mirror
 * (spending/filters.ts); sync drops new rows in and the list follows.
 *
 * The route params ({ accountId, category, merchant, title } and
 * optionally `month`, see spending/routes.ts) set the starting filters,
 * once. What the user changes from there is kept per route in
 * state/viewStore.ts, so it is still there after an unlock.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { StyleSheet, View } from 'react-native';
import EmptyState from '../components/EmptyState';
import Screen from '../components/Screen';
import { accountDetail, type TransactionRow as Tx } from '../db/queries';
import { filterOptions, type FilterOptions } from '../db/spendingQueries';
import { useAppRoute, type TransactionsParams } from '../navigation/types';
import AccountHeader from '../spending/AccountHeader';
import FilterBar from '../spending/FilterBar';
import { activeFilterCount, NO_FILTERS, type TxnFilters } from '../spending/filters';
import FilterSheet from '../spending/FilterSheet';
import { localToday } from '../spending/months';
import { routeExtras } from '../spending/routes';
import { PrimaryButton } from '../spending/TextButton';
import TransactionList from '../spending/TransactionList';
import TransactionSheet from '../spending/TransactionSheet';
import { useLocalQuery } from '../spending/useLocalQuery';
import { usePagedTransactions } from '../spending/usePagedTransactions';
import { rememberTransactions, useViewStore } from '../state/viewStore';
import { useSyncStore } from '../sync/manager';
import { space } from '../theme';

const SEARCH_DEBOUNCE_MS = 250;
const NO_OPTIONS: FilterOptions = { accounts: [], categories: [], firstMonth: null };

function startingFilters(params: TransactionsParams | undefined): TxnFilters {
  const { month } = routeExtras(params);
  return {
    ...NO_FILTERS,
    merchant: params?.merchant ?? null,
    accountIds: params?.accountId != null ? [params.accountId] : [],
    categories: params?.category != null ? [params.category] : [],
    date: month ? { kind: 'month', month } : NO_FILTERS.date,
  };
}

export default function TransactionsScreen() {
  const { key: routeKey, params } = useAppRoute<'Transactions'>();
  const dataVersion = useSyncStore((s) => s.dataVersion);
  const unpaired = useSyncStore((s) => s.status === 'unpaired');
  const today = localToday();

  const [initial] = useState(() => startingFilters(params));
  // Kept outside the screen, because locking the app unmounts it.
  const [saved] = useState(() => useViewStore.getState().transactions[routeKey]);
  const [filters, setFilters] = useState(saved?.filters ?? initial);
  const [searchText, setSearchText] = useState(saved?.searchText ?? '');
  const [sheetOpen, setSheetOpen] = useState(false);
  const [selected, setSelected] = useState<Tx | null>(null);

  useEffect(() => {
    rememberTransactions(routeKey, { filters: filters === initial ? null : filters, searchText });
  }, [routeKey, filters, initial, searchText]);

  // Wait for a pause in typing before asking SQLite again.
  useEffect(() => {
    const t = setTimeout(
      () => setFilters((f) => (f.search === searchText ? f : { ...f, search: searchText })),
      SEARCH_DEBOUNCE_MS,
    );
    return () => clearTimeout(t);
  }, [searchText]);

  const { sections, summary, shownKey, failed, loadMore } = usePagedTransactions(filters, today);
  const options = useLocalQuery(filterOptions, [dataVersion]).data ?? NO_OPTIONS;

  const accountId = filters.accountIds.length === 1 ? filters.accountIds[0] : null;
  const accountQuery = useLocalQuery(
    async () => (accountId == null ? null : accountDetail(accountId)),
    [accountId, dataVersion],
  );
  // The query keeps its last answer while the next is read; don't show
  // one account's balance over another's list.
  const account = accountQuery.data && accountQuery.data.id === accountId ? accountQuery.data : null;

  const accountLabel = (id: number) =>
    options.accounts.find((a) => a.id === id)?.label
    // An account without transactions isn't among the options.
    ?? (account?.id === id ? account.label : 'Account');

  const clearEverything = useCallback(() => {
    setSearchText('');
    setFilters(NO_FILTERS);
  }, []);
  // What the sheet edits: the filters with the search as typed, which the
  // debounce may not have passed on yet.
  const editable = useMemo(() => ({ ...filters, search: searchText }), [filters, searchText]);

  const narrowed = activeFilterCount(filters) > 0 || filters.search.trim() !== '';
  const empty = useMemo(() => {
    if (failed) {
      return <EmptyState icon="⚠️" title="Couldn't read your transactions" message="Pull down to sync and try again." />;
    }
    if (narrowed) {
      return (
        <View style={styles.noMatches}>
          <EmptyState icon="🔎" title="No matches" message="Nothing on this phone matches your search and filters." />
          <PrimaryButton label="Clear filters" onPress={clearEverything} />
        </View>
      );
    }
    return unpaired
      ? <EmptyState title="Not paired yet" message="Pair this phone with your laptop to start syncing." />
      : <EmptyState title="No transactions yet" message="Pull down to sync from your laptop." />;
  }, [failed, narrowed, unpaired, clearEverything]);

  // The pushed title describes the pushed filters; drop it once they change.
  const title = (filters === initial && params?.title) || 'Transactions';

  return (
    <Screen title={title} scroll={false}>
      <FilterBar
        filters={filters}
        searchText={searchText}
        onSearchText={setSearchText}
        accountLabel={accountLabel}
        onChange={setFilters}
        onClear={() => setFilters({ ...NO_FILTERS, search: searchText })}
        onOpenFilters={() => setSheetOpen(true)}
        summary={summary}
      />
      <TransactionList
        header={account ? <AccountHeader account={account} /> : null}
        sections={sections}
        topKey={shownKey}
        loading={!summary && !failed}
        onEndReached={loadMore}
        onSelect={setSelected}
        showAccount={accountId == null}
        empty={empty}
      />
      <FilterSheet
        visible={sheetOpen}
        filters={editable}
        options={options}
        today={today}
        onApply={setFilters}
        onClose={() => setSheetOpen(false)}
      />
      <TransactionSheet tx={selected} onClose={() => setSelected(null)} />
    </Screen>
  );
}

const styles = StyleSheet.create({
  noMatches: { alignItems: 'center', paddingBottom: space(8) },
});
