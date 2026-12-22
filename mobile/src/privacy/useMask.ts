/**
 * Masking for screens that build their own strings.
 *
 *   mask(text)  what to draw      "$1,234" → "$••••"
 *   say(text)   what to speak     "$1,234" → "Amount hidden"
 *
 * Both return the text untouched while amounts are shown. The returned
 * object is one of two constants, so it is safe in dependency arrays.
 */
import { maskMoney, speakMasked } from './policy';
import { useHideAmounts } from './store';

export interface Mask {
  hidden: boolean;
  mask(text: string): string;
  say(text: string): string;
}

const same = (text: string) => text;
const SHOWN: Mask = { hidden: false, mask: same, say: same };
const HIDDEN: Mask = { hidden: true, mask: maskMoney, say: speakMasked };

export function useMask(): Mask {
  return useHideAmounts() ? HIDDEN : SHOWN;
}
