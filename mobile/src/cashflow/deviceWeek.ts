/** The iPhone's first day of the week, read once from its own settings. */
import { Settings } from 'react-native';
import { firstWeekday } from './calendar';

let cached: number | undefined;

export function deviceFirstWeekday(): number {
  if (cached !== undefined) return cached;
  let chosen: unknown;
  let locale: string | undefined;
  try {
    // The app's defaults include the system-wide ones.
    chosen = Settings.get('AppleFirstWeekday');
    const l: unknown = Settings.get('AppleLocale');
    locale = typeof l === 'string' ? l : Intl.DateTimeFormat().resolvedOptions().locale;
  } catch {
    // Not iOS, or not available: Sunday.
  }
  return (cached = firstWeekday(chosen, locale));
}
