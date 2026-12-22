/**
 * The Recurring screen's numbers: grouping, the next seven days, price
 * changes and shares. Pure (scripts/test-recurring-view.mjs).
 *
 * Bills and subscriptions only. Recurring income is on Paychecks.
 */
import type { RecurringDoc, RecurringItem } from '../docs/types';
import { daysBetween } from '../spending/months';

export interface PriceChange {
  item: RecurringItem;
  from: number;
  to: number;
  since: string;
  /** What the change adds to an average month; negative = cheaper. */
  perMonth: number;
}

export interface Share {
  key: string;
  label: string;
  value: number;
  /** 0..1 of the active cost. */
  share: number;
}

export interface RecurringView {
  /** No bill found at all, active or stopped. */
  empty: boolean;
  /** Active items only; the laptop's total also counts stopped ones. */
  monthly: number;
  annual: number;
  activeCount: number;
  /** A month of the stopped items, left out of `monthly`. */
  stoppedMonthly: number;
  soon: RecurringItem[];
  soonTotal: number;
  changes: PriceChange[];
  /** Non-empty groups, each most expensive first. */
  groups: { key: 'monthly' | 'annual' | 'other'; title: string; items: RecurringItem[]; monthly: number }[];
  stopped: RecurringItem[];
  shares: Share[];
}

/** Items named in the ring; the rest are added up as "Other". */
export const TOP_SHARES = 5;
export const OTHER = '\u0000other';
const SOON_DAYS = 7;

const byCost = (a: RecurringItem, b: RecurringItem) =>
  b.monthly_cost - a.monthly_cost || (a.merchant < b.merchant ? -1 : 1);
const sum = (items: readonly RecurringItem[]) => items.reduce((s, i) => s + i.monthly_cost, 0);

/** A change per charge, spread over the months the way monthly_cost is. */
function perMonth(i: RecurringItem, delta: number): number {
  return i.amount > 0 ? (delta * i.monthly_cost) / i.amount : delta;
}

export function recurringView(doc: RecurringDoc, today: string): RecurringView {
  const bills = doc.items.filter((i) => !i.is_income);
  const active = bills.filter((i) => i.status === 'active').sort(byCost);
  const stopped = bills.filter((i) => i.status !== 'active').sort(byCost);
  const monthly = Math.max(0, doc.totals.monthly_cost - doc.totals.stale_monthly_cost);

  const soon = active
    .filter((i) => {
      const n = i.next_date == null ? -1 : daysBetween(today, i.next_date);
      return n >= 0 && n <= SOON_DAYS;
    })
    .sort((a, b) => (a.next_date! < b.next_date! ? -1 : a.next_date! > b.next_date! ? 1 : byCost(a, b)));

  const changes = active
    .flatMap((item): PriceChange[] => {
      const c = item.price_change;
      if (!c || c.old_amount === c.new_amount) return [];
      return [{
        item, from: c.old_amount, to: c.new_amount, since: c.since,
        perMonth: perMonth(item, c.new_amount - c.old_amount),
      }];
    })
    .sort((a, b) => Math.abs(b.perMonth) - Math.abs(a.perMonth));

  const of = (key: 'monthly' | 'annual' | 'other', title: string, test: (i: RecurringItem) => boolean) => {
    const items = active.filter(test);
    return { key, title, items, monthly: sum(items) };
  };
  const groups = [
    of('monthly', 'Every month', (i) => i.cadence === 'monthly'),
    of('annual', 'Every year', (i) => i.cadence === 'annual'),
    of('other', 'Other schedules', (i) => i.cadence !== 'monthly' && i.cadence !== 'annual'),
  ].filter((g) => g.items.length > 0);

  return {
    empty: bills.length === 0,
    monthly,
    annual: monthly * 12,
    // From the counts, like `monthly`: the list stops at 100 items.
    activeCount: Math.max(active.length, doc.counts.outflow - doc.counts.stale),
    stoppedMonthly: doc.totals.stale_monthly_cost,
    soon,
    soonTotal: soon.reduce((s, i) => s + i.amount, 0),
    changes,
    groups,
    stopped,
    shares: shares(active, monthly),
  };
}

/** The biggest few and everything else. The document lists at most 100
 *  items, so "Other" is measured from the total rather than added up. */
function shares(active: readonly RecurringItem[], total: number): Share[] {
  const base = Math.max(total, sum(active));
  if (base <= 0) return [];
  // "Other" standing for a single item might as well name it.
  const top = active.length <= TOP_SHARES + 1 ? active : active.slice(0, TOP_SHARES);
  const out = top
    .filter((i) => i.monthly_cost > 0)
    .map((i) => ({ key: i.merchant, label: i.merchant, value: i.monthly_cost, share: i.monthly_cost / base }));
  const rest = base - out.reduce((s, x) => s + x.value, 0);
  if (rest >= 0.5) out.push({ key: OTHER, label: 'Everything else', value: rest, share: rest / base });
  return out;
}

export function percent(share: number): string {
  const p = share * 100;
  return p > 0 && p < 1 ? 'under 1%' : `${Math.round(p)}%`;
}
