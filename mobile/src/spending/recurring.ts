/**
 * "Looks recurring": pure, deliberately strict. A wrong hint costs more
 * trust than a missing one, and the laptop has the full detector.
 *
 * All of these must hold for the latest charges (at most 12):
 *   - enough of them: 5 weekly, 4 every two weeks or monthly, 3 otherwise
 *   - the median gap fits a known cadence and EVERY gap is within its slack
 *   - every amount is within 20% of the median amount
 *   - the next charge isn't overdue by more than half an interval
 */
import { daysBetween } from './months';

export interface Charge {
  date: string;
  amount: number;
}

export interface Recurring {
  label: string;
  /** Median amount per charge. */
  amount: number;
}

const CADENCES = [
  { label: 'every week', days: 7, slack: 2, min: 5 },
  { label: 'every two weeks', days: 14, slack: 3, min: 4 },
  { label: 'every month', days: 30.4, slack: 5, min: 4 },
  { label: 'every three months', days: 91, slack: 10, min: 3 },
  { label: 'every year', days: 365, slack: 15, min: 3 },
];
const AMOUNT_SLACK = 0.2;
const WINDOW = 12;

export function median(xs: readonly number[]): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/** Same-day charges are one visit. Oldest first. */
function byDate(charges: readonly Charge[]): Charge[] {
  const days = new Map<string, number>();
  for (const c of charges) {
    if (c.amount > 0) days.set(c.date, (days.get(c.date) ?? 0) + c.amount);
  }
  return [...days].map(([date, amount]) => ({ date, amount })).sort((a, b) => (a.date < b.date ? -1 : 1));
}

const gapsOf = (cs: readonly Charge[]) => cs.slice(1).map((c, i) => daysBetween(cs[i].date, c.date));

/** Median days between visits; null with fewer than three visits. */
export function typicalInterval(charges: readonly Charge[]): number | null {
  const cs = byDate(charges);
  return cs.length >= 3 ? Math.round(median(gapsOf(cs))) : null;
}

export function detectRecurring(charges: readonly Charge[], today: string): Recurring | null {
  const cs = byDate(charges).slice(-WINDOW);
  if (cs.length < 3) return null;
  const gaps = gapsOf(cs);
  const typical = median(gaps);
  const cadence = CADENCES.find((c) => Math.abs(typical - c.days) <= c.slack);
  if (!cadence || cs.length < cadence.min) return null;
  if (gaps.some((g) => Math.abs(g - cadence.days) > cadence.slack)) return null;
  const amount = median(cs.map((c) => c.amount));
  if (cs.some((c) => Math.abs(c.amount - amount) > amount * AMOUNT_SLACK)) return null;
  if (daysBetween(cs[cs.length - 1].date, today) > cadence.days * 1.5) return null;
  return { label: cadence.label, amount };
}

/** 'every day', 'about every 9 days', 'about every 3 months'. */
export function intervalLabel(days: number): string {
  if (days <= 1) return 'every day';
  if (days < 45) return `about every ${days} days`;
  return `about every ${Math.round(days / 30.4)} months`;
}
