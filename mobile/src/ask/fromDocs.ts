/**
 * Ask's answers from the documents the laptop worked out at the last sync:
 * loans, goals, retirement and investments. Pure: the caller passes in the
 * formatters (scripts/test-ask-docs.mjs). Figures and verdicts are the
 * laptop's, and match the screen each document belongs to.
 */
import type { Formatters } from '../docs/summaries';
import type { GoalsDoc, InvestmentsDoc, Loan, LoansDoc, RetirementDoc } from '../docs/types';
import { gainView, isPartial } from '../investing/view';
import { goalNeed, goalPercent, goalStatus, isPaidOff, moneyLasts, sortLoans, totalOwed } from '../planning/math';
import type { LoanWord } from './intent';

export interface DocAnswer {
  answer: string;
  rows?: { label: string; sub?: string; value: string }[];
}

const monthYear = (iso: string) =>
  new Date(`${iso.slice(0, 10)}T00:00:00`).toLocaleDateString('en-US', { month: 'long', year: 'numeric' });

const KIND: Record<LoanWord, RegExp> = {
  mortgage: /mortgage/i,
  auto: /auto|car|vehicle/i,
  student: /student/i,
  personal: /personal/i,
  heloc: /heloc|home equity|line of credit/i,
};

/** When it ends, or why there is no date. */
function ends(l: Loan): string {
  if (isPaidOff(l)) return 'paid off';
  if (l.never_pays_off) return 'never at this payment';
  return l.payoff_date ? monthYear(l.payoff_date) : 'date unknown';
}

export function loansAnswer(d: LoansDoc, which: LoanWord | null, f: Formatters): DocAnswer {
  const loans = sortLoans(d.loans).filter((l) => !which || KIND[which].test(`${l.kind ?? ''} ${l.name}`));
  if (loans.length === 0) {
    return { answer: which ? "I don't see that loan on this phone." : 'There are no loans on file.' };
  }
  const rows = loans.map((l) => ({ label: l.name, sub: ends(l), value: f.money(l.balance) }));
  if (loans.length === 1) {
    const l = loans[0];
    if (isPaidOff(l)) return { answer: `${l.name} is paid off.` };
    const owed = `${l.name}: ${f.money(l.balance)} left`;
    if (l.never_pays_off) return { answer: `${owed}. The payment doesn't cover the interest, so it never pays off as it stands.` };
    if (!l.payoff_date) return { answer: `${owed}. The laptop doesn't have its rate and payment, so there is no payoff date.` };
    return { answer: `${owed}, paid off in ${monthYear(l.payoff_date)} at the current payment.` };
  }
  const { debt_free_date: free, never_pays_off: never } = d.summary.totals;
  // The laptop's date covers every loan with known terms, so only quote it for all of them.
  const last = which ? null : never
    ? ' At the current payments they are never all paid off.'
    : free
      ? ` The last one is paid off in ${monthYear(free)}${d.summary.excluded.length ? ', not counting loans without terms' : ''}.`
      : null;
  return { answer: `${f.money(totalOwed(loans))} left on ${loans.length} loans.${last ?? ''}`, rows };
}

export function goalsAnswer(d: GoalsDoc, emergency: boolean, today: string, f: Formatters): DocAnswer {
  const goals = emergency
    ? d.goals.filter((g) => g.goal_type === 'emergency' || /emergency/i.test(g.name))
    : d.goals;
  if (goals.length === 0) {
    return { answer: emergency ? "I don't see an emergency fund goal." : 'No goals are set up. They are added on the laptop.' };
  }
  const amount = (g: (typeof goals)[number]) => `${f.money(g.current_amount)} of ${f.money(g.target_amount)}`;
  if (goals.length === 1) {
    const g = goals[0];
    const need = goalNeed(g, today, f.money);
    return { answer: `${g.name}: ${amount(g)} (${goalPercent(g)}). ${goalStatus(g).label}.${need ? ` ${need}.` : ''}` };
  }
  const done = goals.filter((g) => g.reached).length;
  const behind = goals.filter((g) => !g.reached && g.on_track === false).map((g) => g.name);
  const parts = [`${done} of ${goals.length} goals reached.`, behind.length ? `Behind on ${behind.join(', ')}.` : ''];
  return {
    answer: parts.filter(Boolean).join(' '),
    rows: goals.map((g) => ({ label: g.name, sub: `${goalPercent(g)} · ${goalStatus(g).label}`, value: amount(g) })),
  };
}

export function retirementAnswer(d: RetirementDoc, f: Formatters): DocAnswer {
  const { inputs: i, summary: s } = d;
  const at = `${f.money(s.projected_balance)} at ${i.retirement_age}, in today's dollars`;
  // A verdict on someone else's assumptions would read as one on the owner's.
  if (d.uses_default_inputs) {
    return { answer: `With example numbers, not your plan: ${at}. Save your own on the laptop's Retirement page.` };
  }
  const lasts = moneyLasts(d);
  const money = lasts === '—' ? '' : ` The money ${lasts.startsWith('Past') ? `lasts past ${lasts.slice(5)}` : `runs out at ${s.depleted_age}`}.`;
  return { answer: `Your plan is ${s.on_track ? 'on track' : 'not on track'}: ${at}.${money}` };
}

export function investmentsAnswer(d: InvestmentsDoc, f: Formatters): DocAnswer {
  const g = gainView(d.totals.measured, d.totals);
  const pct = g?.pct == null ? '' : ` (${(Math.abs(g.pct) * 100).toFixed(1)}%)`;
  const gain = g
    ? ` ${g.gain < 0 ? 'Down' : 'Up'} ${f.money(Math.abs(g.gain))}${pct} on what you paid${isPartial(g.coverage) ? ', for the part with a known cost' : ''}.`
    : '';
  return {
    answer: `Your investments are worth ${f.money(d.totals.value)}, ${f.money(d.totals.cash)} of it cash.${gain}`,
    rows: d.accounts.slice(0, 8).map((a) => ({ label: a.name, sub: a.institution ?? undefined, value: f.money(a.value) })),
  };
}
