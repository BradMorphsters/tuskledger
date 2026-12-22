/**
 * Reads for the Wealth tab. Totals always come from queries.ts; this file
 * only adds the columns those functions don't return.
 */
import {
  buildPositions,
  cleanHistory,
  type HistoryPoint,
  type HoldingMeta,
  type InvestmentAccount,
  type Position,
  type Slice,
  slicesByAccount,
  slicesByClass,
  type SnapshotRow,
} from '../wealth/math';
import {
  type AccountBreakdownGroup,
  accountsBreakdown,
  type InvestmentsRollup,
  investmentsRollup,
  listHoldings,
  netWorth,
  type NetWorthSnapshot,
} from './queries';
import { getDb } from './sqlite';

export interface Portfolio {
  rollup: InvestmentsRollup;
  /** One entry per security, largest first. */
  positions: Position[];
  byClass: Slice[];
  byAccount: Slice[];
}

export async function portfolio(): Promise<Portfolio> {
  const db = await getDb();
  const [holdings, rollup, meta, accounts] = await Promise.all([
    listHoldings(),
    investmentsRollup(),
    db.getAllAsync<Omit<HoldingMeta, 'is_cash'> & { is_cash: number | null }>(
      `SELECT h.id, h.account_id, h.plaid_security_id, h.updated_at,
              s.is_cash_equivalent AS is_cash,
              CASE WHEN h.institution_price IS NULL
                   THEN substr(s.close_price_as_of, 1, 10) END AS close_price_date
       FROM holdings h
       LEFT JOIN securities s USING (plaid_security_id)`,
    ),
    // Same accounts as investmentsRollup(): the slices add up to its total.
    db.getAllAsync<InvestmentAccount>(
      `SELECT id, COALESCE(custom_name, name) AS label,
              COALESCE(current_balance, 0) AS balance
       FROM accounts WHERE type = 'investment' AND COALESCE(status, 'active') != 'closed'`,
    ),
  ]);
  const facts = meta.map((m) => ({ ...m, is_cash: m.is_cash === 1 }));
  const positions = buildPositions(holdings, facts);
  return {
    rollup,
    positions,
    byClass: slicesByClass(positions, rollup.total_value),
    byAccount: slicesByAccount(holdings, facts, accounts),
  };
}

export interface WealthOverview {
  net: NetWorthSnapshot;
  groups: AccountBreakdownGroup[];
  /** accounts.id → institution name. */
  institutions: Map<number, string>;
  /** Every snapshot in the mirror, oldest first. */
  history: HistoryPoint[];
  portfolio: Portfolio;
}

export async function wealthOverview(): Promise<WealthOverview> {
  const db = await getDb();
  const [net, groups, banks, snapshots, investments] = await Promise.all([
    netWorth(),
    accountsBreakdown(),
    db.getAllAsync<{ id: number; institution_name: string }>(
      'SELECT id, institution_name FROM accounts WHERE institution_name IS NOT NULL',
    ),
    // netWorthHistory() returns net worth only; this adds the split.
    db.getAllAsync<SnapshotRow>(
      `SELECT date, net_worth, total_assets, total_liabilities
       FROM net_worth_snapshots ORDER BY date ASC`,
    ),
    portfolio(),
  ]);
  return {
    net,
    groups,
    institutions: new Map(banks.map((b) => [b.id, b.institution_name])),
    history: cleanHistory(snapshots),
    portfolio: investments,
  };
}
