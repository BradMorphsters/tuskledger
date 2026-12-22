/** Words for a date relative to today. Pure. Dates are local 'YYYY-MM-DD'. */
import { daysBetween } from '../spending/months';

/** 'today', 'tomorrow', 'in 6 days', '3 days ago'. */
export function relativeDay(iso: string, today: string): string {
  const n = daysBetween(today, iso);
  if (n === 0) return 'today';
  if (n === 1) return 'tomorrow';
  if (n === -1) return 'yesterday';
  return n > 0 ? `in ${n} days` : `${-n} days ago`;
}

const CADENCE: Record<string, string> = {
  weekly: 'Weekly',
  'bi-weekly': 'Every 2 weeks',
  'four-weekly': 'Every 4 weeks',
  'semi-monthly': 'Twice a month',
  monthly: 'Monthly',
  quarterly: 'Every 3 months',
  annual: 'Yearly',
};

/** Falls back to the laptop's own word for a cadence this app doesn't know. */
export const cadenceLabel = (c: string) => CADENCE[c] ?? c;
