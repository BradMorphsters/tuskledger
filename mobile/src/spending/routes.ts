/**
 * Two extra, optional route params: the month being looked at, and what
 * kind of money the tapped row was. They let Spending open a category in
 * the month on screen, and an employer's page open on deposits. Screens
 * pushed without them start on their usual defaults.
 *
 * Declared in navigation/types.ts; validated here on the way in.
 */
import { isMonth } from './months';
import type { Flow } from './sql';

export interface RouteExtras {
  month?: string;
  flow?: Flow;
}

export function withExtras<P extends object>(params: P, extras: RouteExtras): P & RouteExtras {
  return { ...params, ...extras };
}

export function routeExtras(params: object | undefined): { month: string | null; flow: Flow | null } {
  const p = (params ?? {}) as { month?: unknown; flow?: unknown };
  return {
    month: isMonth(p.month) ? p.month : null,
    flow: p.flow === 'spending' || p.flow === 'income' || p.flow === 'transfers' ? p.flow : null,
  };
}
