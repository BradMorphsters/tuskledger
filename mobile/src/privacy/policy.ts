/**
 * Privacy rules as pure functions: when to lock, when to prompt, and how
 * to mask money. No React Native or Expo imports, so
 * scripts/test-privacy.mjs can exercise all of it under plain Node.
 */

// ---------------------------------------------------------------- locking

export interface GraceOption {
  label: string;
  ms: number;
}

/** "Require Face ID" choices, in the order Settings shows them. */
export const GRACE_OPTIONS: readonly GraceOption[] = [
  { label: 'Immediately', ms: 0 },
  { label: 'After 1 minute', ms: 60_000 },
  { label: 'After 5 minutes', ms: 5 * 60_000 },
  { label: 'After 15 minutes', ms: 15 * 60_000 },
];

export const DEFAULT_GRACE_MS = 0;

/** Parse a stored grace value; anything not on the list → the strictest. */
export function parseGraceMs(raw: string | null | undefined): number {
  const n = raw ? Number(raw) : NaN;
  return GRACE_OPTIONS.some((o) => o.ms === n) ? n : DEFAULT_GRACE_MS;
}

export interface LockInput {
  lockEnabled: boolean;
  /** When the app went to the background. Null = cold start. */
  backgroundedAtMs: number | null;
  nowMs: number;
  graceMs: number;
}

/**
 * Should the app be locked as it comes to the foreground?
 *
 * Null means cold start, NOT "never left": a caller that merely saw an
 * inactive → active flicker must not ask (see noteForegrounded in store.ts).
 */
export function shouldLockOnForeground(i: LockInput): boolean {
  if (!i.lockEnabled) return false;
  if (i.backgroundedAtMs === null) return true;
  if (!(i.graceMs > 0)) return true;
  const away = i.nowMs - i.backgroundedAtMs;
  // Clock moved backwards (or a junk timestamp): time away is unknowable,
  // so take the safe side.
  if (!(away >= 0)) return true;
  return away > i.graceMs;
}

// ------------------------------------------------------------- prompting

/**
 * Decides when the lock screen may raise the system auth sheet by itself.
 *
 * The sheet makes our own app `inactive` and then `active` again, so
 * "prompt on active" would re-prompt forever after a cancel. The rule is:
 * one automatic prompt per arrival, where only a real trip to the
 * background counts as a new arrival. After that the Unlock button is the
 * only way to prompt.
 */
export interface PromptState {
  /** An automatic prompt is owed the next time the app is active. */
  pending: boolean;
  inFlight: boolean;
  /** The app reached `background` while the sheet was up. */
  leftDuringPrompt: boolean;
  /** Automatic prompts re-issued because iOS cancelled the sheet. */
  retries: number;
}

export const INITIAL_PROMPT: PromptState = {
  pending: true,
  inFlight: false,
  leftDuringPrompt: false,
  retries: 0,
};

export function promptBackgrounded(s: PromptState): PromptState {
  return s.inFlight
    ? { ...s, leftDuringPrompt: true }
    : { ...s, pending: true, retries: 0 };
}

export function promptStarted(s: PromptState): PromptState {
  return { ...s, pending: false, inFlight: true, leftDuringPrompt: false };
}

/**
 * Leaving mid-prompt makes iOS cancel the sheet; coming back should ask
 * again. Capped at one retry in case the sheet itself is what backgrounded us.
 */
export function promptFinished(s: PromptState, error?: string): PromptState {
  const again = s.leftDuringPrompt && isInterruption(error) && s.retries < 1;
  return {
    pending: again,
    inFlight: false,
    leftDuringPrompt: false,
    retries: again ? s.retries + 1 : s.retries,
  };
}

export function shouldAutoPrompt(s: PromptState, appActive: boolean): boolean {
  return appActive && s.pending && !s.inFlight;
}

/** The system, not the user, dismissed the sheet. */
export function isInterruption(error?: string): boolean {
  return error === 'system_cancel' || error === 'app_cancel';
}

/** Calm one-liner for an auth error code; never blames, always says what next. */
export function authErrorMessage(error?: string): string {
  switch (error) {
    case 'user_cancel':
    case 'system_cancel':
    case 'app_cancel':
      return 'Unlock was cancelled. Tap Unlock to try again.';
    case 'lockout':
      return 'Too many attempts. Tap Unlock and use your iPhone passcode.';
    case 'passcode_not_set':
      return 'Set a passcode in iPhone Settings, then come back to unlock.';
    case 'unavailable':
      return "This version of the app can't use Face ID.";
    default:
      return "That didn't work. Tap Unlock to try again.";
  }
}

// --------------------------------------------------------------- masking

const DOTS = '••••';

/** What VoiceOver should say in place of a masked figure. */
export const HIDDEN_LABEL = 'Amount hidden';

// Digits are spelled out by range because toLocaleString() follows the
// phone's region, and \p{Nd} support varies between Hermes versions.
const D = '[0-9\\u0660-\\u0669\\u06F0-\\u06F9\\u0966-\\u096F]';
const SEP = "[.,'\\u2019\\u00A0\\u202F\\u2009\\u066B\\u066C]";
const SIGN = '[+\\-\\u2212\\u2013]';
const DASH = '[-\\u2013\\u2014]';
const SYM = '[$€£¥₹₩₽₺₪₫₱₦฿₴₿¢]';
const CODE = '(?:USD|EUR|GBP|CAD|AUD|NZD|CHF|JPY|CNY|INR|MXN|BRL|SEK|NOK|DKK)';
// "1 234,56" (space-grouped) first, then every other shape, then 1e21.
const NUM = `(?:${D}{1,3}(?: ${D}{3})+(?!${D})(?:[.,]${D}+)?|[.,]?${D}+(?:${SEP}${D}+)*(?:[eE][+-]?${D}+)?)`;
// "k" / " million" reveal the magnitude, so they go too.
const MAG = '(?:\\s?(?:thousand|million|billion|trillion|bn|mm|mn|[kmbt])(?![A-Za-z]))?';
const AMT = NUM + MAG;
// "$20–45" / "$20-$45": the second half must not survive on its own.
const RANGE = `(?:${DASH}${SYM}?${AMT})*`;

const RE_PREFIX = new RegExp(`(${SIGN}?)(${SYM})\\s?(${SIGN}?)${AMT}${RANGE}`, 'gi');
const RE_CODE = new RegExp(`(${SIGN}?)\\b(${CODE})\\s?(${SIGN}?)${AMT}${RANGE}`, 'g');
const RE_SUFFIX = new RegExp(
  `(${SIGN}?)${AMT}(?:${DASH}${AMT})?(\\s?(?:${SYM}(?!\\s?[•0-9])|(?:${CODE}|dollars?|cents?|bucks)\\b))`,
  'gi',
);
const RE_PERCENT = new RegExp(`(${SIGN}?)${NUM}(?:${DASH}${NUM})?\\s?(?:[%\\u066A]|percent\\b)`, 'gi');
const RE_BARE = new RegExp(`^(\\s*)(${SIGN}?)(\\(?)${AMT}(\\)?\\s*)$`, 'i');

/** One minus glyph, so masked columns line up whatever the formatter used. */
const sign = (s: string) => (s === '' || s === '+' ? s : '−');

/**
 * Replace every figure in `text` with a fixed-width mask. Sign, currency
 * symbol and surrounding words stay; digits and magnitude do not. Works on
 * a formatted amount ("-$1,234.56" → "−$••••"), a percentage ("12.5%" →
 * "••%"), a bare number, or a sentence containing them. Text with no
 * figures ("—"), and ordinary numbers inside prose (dates, counts), pass
 * through unchanged.
 */
export function maskMoney(text: string): string {
  const bare = RE_BARE.exec(text);
  if (bare) return `${bare[1]}${sign(bare[2])}${bare[3]}${DOTS}${bare[4]}`;
  return text
    .replace(RE_PREFIX, (_m, a: string, sym: string, b: string) => `${sign(a || b)}${sym}${DOTS}`)
    .replace(RE_CODE, (_m, a: string, code: string, b: string) => `${sign(a || b)}${code} ${DOTS}`)
    .replace(RE_SUFFIX, (_m, a: string, unit: string) => `${sign(a)}${DOTS}${unit}`)
    .replace(RE_PERCENT, (_m, a: string) => `${sign(a)}••%`);
}

// "(?!…)" leaves an account mask such as "••••1234" alone.
const RE_SAY_AMOUNT = new RegExp(`${SIGN}?(?:${SYM}|${CODE} )?${DOTS}(?!${D})(?:\\s?${SYM})?`, 'g');
const RE_SAY_PERCENT = new RegExp(`${SIGN}?••%`, 'g');

/** The same mask in words, for accessibility labels: dots don't read well. */
export function speakMasked(text: string): string {
  return maskMoney(text)
    .replace(RE_SAY_AMOUNT, HIDDEN_LABEL)
    .replace(RE_SAY_PERCENT, 'Percentage hidden');
}

export function maskIfHidden(text: string, hidden: boolean): string {
  return hidden ? maskMoney(text) : text;
}
