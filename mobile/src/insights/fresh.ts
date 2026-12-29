/**
 * Are the cached estimates still about today? Without the laptop they can be
 * days old. Pure (scripts/test-ask-docs.mjs). Dates are local 'YYYY-MM-DD'.
 */
import { addDays } from '../spending/months';

/** Its payday has passed, so it says nothing about the money there is now. */
export const estimateEnded = (e: { next_paycheck_date: string }, today: string): boolean =>
  e.next_paycheck_date < today;

/** The digest's week is the current one; a day's grace for the first sync. */
export const digestIsCurrent = (d: { week_end: string }, today: string): boolean =>
  addDays(d.week_end, 1) >= today;
