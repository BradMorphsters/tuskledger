/**
 * Shaping category and budget rows for display: pure, no React Native.
 */

export interface CategoryAmount {
  category: string;
  amount: number;
  /** Previous month, up to the same day while the month is running. */
  previous: number;
  cnt: number;
}

export interface Breakdown {
  top: CategoryAmount[];
  /** The rest, shown together as "Other". Empty, or two or more. */
  rest: CategoryAmount[];
  /** Sum of every category with net spending: what shares are out of. */
  total: number;
  /** Money back in categories where refunds beat purchases (positive). */
  refunded: number;
}

/** A ring can't draw a negative slice, so net refunds are set apart. */
export function breakdown(rows: readonly CategoryAmount[], topCount = 6): Breakdown {
  const spent = rows.filter((r) => r.amount > 0).sort((a, b) => b.amount - a.amount);
  // An "Other" holding one category would only hide its name.
  const cut = spent.length <= topCount + 1 ? spent.length : topCount;
  return {
    top: spent.slice(0, cut),
    rest: spent.slice(cut),
    total: spent.reduce((s, r) => s + r.amount, 0),
    refunded: rows.reduce((s, r) => s + Math.max(0, -r.amount), 0),
  };
}

/** '24%', '<1%'. */
export function shareLabel(amount: number, total: number): string {
  if (!(total > 0)) return '0%';
  const p = (amount / total) * 100;
  return p > 0 && p < 1 ? '<1%' : `${Math.round(p)}%`;
}

/**
 * Colour slot per category. Its place in the all-time ranking decides, so
 * a category keeps its colour from month to month. Two that would share a
 * slot are separated: the lower-ranked one takes the next free slot.
 */
export function colorSlots(shown: readonly string[], ranking: readonly string[], slots: number): Map<string, number> {
  const rank = new Map(ranking.map((c, i) => [c, i]));
  const at = (c: string) => rank.get(c) ?? ranking.length;
  const out = new Map<string, number>();
  const used = new Set<number>();
  for (const c of [...shown].sort((a, b) => at(a) - at(b))) {
    let slot = at(c) % slots;
    for (let i = 0; i < slots && used.has(slot); i++) slot = (slot + 1) % slots;
    used.add(slot);
    out.set(c, slot);
  }
  return out;
}

export interface BudgetLine {
  category: string;
  limit: number;
  spent: number;
  /** spent / limit; Infinity for spending against a zero limit. */
  used: number;
}

/** Same clamp as budgetProgress(): net refunds show as 0, not below. */
export function budgetLine(category: string, limit: number, netSpent: number | null): BudgetLine {
  const spent = Math.max(0, netSpent ?? 0);
  return { category, limit, spent, used: usedShare(spent, limit) };
}

export function usedShare(spent: number, limit: number): number {
  if (limit > 0) return Math.max(0, spent) / limit;
  return spent > 0 ? Infinity : 0;
}

/** Most at risk first. */
export function byRisk(a: BudgetLine, b: BudgetLine): number {
  if (a.used !== b.used) return a.used > b.used ? -1 : 1;
  return b.limit - a.limit || a.category.localeCompare(b.category);
}

/** 'close' = 80% or more used; 'limit' = exactly all of it. */
export type BudgetState = 'ok' | 'close' | 'limit' | 'over';

/**
 * The one rule for how a budget is doing: Home, the Spending tab, Ask Tusk
 * and the notifications all use it. To the cent, so that adding up floats
 * can't push a budget that is exactly spent over its limit.
 */
export function budgetState(spent: number, limit: number): BudgetState {
  const left = Math.round((limit - spent) * 100);
  if (left < 0) return 'over';
  if (!(limit > 0)) return 'ok';
  return left === 0 ? 'limit' : spent / limit >= 0.8 ? 'close' : 'ok';
}

/** Its colour. Spent to the limit is still within budget, so not red. */
export function budgetTone(spent: number, limit: number): 'ok' | 'warning' | 'expense' {
  const state = budgetState(spent, limit);
  return state === 'over' ? 'expense' : state === 'ok' ? 'ok' : 'warning';
}
