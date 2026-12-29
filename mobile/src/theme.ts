/**
 * Design system — dark-first, warm-gold brand, with a matching light
 * palette (warm off-white page, white cards, a deeper gold).
 *
 * Consistent with the laptop UI's general feel (warm neutrals,
 * money-positive green, money-negative red) without being a literal
 * port — phone screens are read one-handed from the couch, so type
 * scales are bigger, density is lower, and money numerals dominate.
 *
 * Conventions:
 *   - Every money numeral uses fontVariant: ['tabular-nums'] (see
 *     components/MoneyText) so columns of figures align.
 *   - Section labels are 11pt UPPERCASE letterspaced captions.
 *   - Screen padding 20, card padding 16, card radius 16.
 *   - Colours are never imported directly. Components read them from
 *     useTheme(), stylesheets are built with makeStyles(), and plain
 *     helpers take a Palette argument, so everything follows the scheme.
 *   - Every text colour is at least 4.5:1 on bg, surface and
 *     surfaceElevated in both palettes. Re-check when changing one.
 */
import {
  StyleSheet,
  useColorScheme,
  type ImageStyle,
  type TextStyle,
  type ViewStyle,
} from 'react-native';
import { Easing } from 'react-native-reanimated';
import { useThemeStore } from './state/themeStore';

export type Scheme = 'light' | 'dark';
export type ThemePreference = 'system' | 'light' | 'dark';

export type Palette = {
  // Surfaces
  bg: string;
  surface: string;
  surfaceElevated: string;
  border: string;
  borderSubtle: string;
  // Text
  text: string;
  textMuted: string;
  textFaint: string;
  // Brand + semantics
  accent: string;
  income: string;
  expense: string;
  warning: string;
  link: string;
  // Subtle alpha tints for chips / badges / soft banners
  accentBg: string;
  incomeBg: string;
  expenseBg: string;
  warningBg: string;
  /** Text/icon color when sitting on an accent- or warning-filled surface. */
  onAccent: string;
};

export const darkColors: Palette = {
  // Surfaces
  bg: '#0e0f12',
  surface: '#16181d',
  surfaceElevated: '#1d2027',
  border: '#262b33',
  borderSubtle: '#1c2026',

  // Text
  text: '#f3f4f6',
  textMuted: '#9aa0a6',
  textFaint: '#828996',

  // Brand + semantics
  accent: '#c9a86a', // tusk warm gold
  income: '#5cd6a4',
  expense: '#ef6f6c',
  warning: '#ffb454',
  link: '#74a9ff',

  // Subtle alpha tints for chips / badges / soft banners
  accentBg: 'rgba(201, 168, 106, 0.14)',
  incomeBg: 'rgba(92, 214, 164, 0.13)',
  expenseBg: 'rgba(239, 111, 108, 0.13)',
  warningBg: 'rgba(255, 180, 84, 0.12)',

  onAccent: '#0e0f12',
};

export const lightColors: Palette = {
  // Surfaces
  bg: '#f8f5ef',
  surface: '#ffffff',
  surfaceElevated: '#f1ece2',
  border: '#ddd5c6',
  borderSubtle: '#e9e3d7',

  // Text
  text: '#1f1b14',
  textMuted: '#5c5547',
  textFaint: '#6b6454',

  // Brand + semantics
  accent: '#7f5c14', // tusk gold, deepened until it reads as text on cream
  income: '#116845',
  expense: '#b3261e',
  warning: '#8a4f00',
  link: '#1d5bb8',

  // Subtle alpha tints for chips / badges / soft banners
  accentBg: 'rgba(127, 92, 20, 0.12)',
  incomeBg: 'rgba(17, 104, 69, 0.10)',
  expenseBg: 'rgba(179, 38, 30, 0.09)',
  warningBg: 'rgba(138, 79, 0, 0.12)',

  onAccent: '#ffffff',
};

/**
 * The app icon's own colours, for the lock, the app-switcher cover and the
 * launch screen. The same in light and dark, like the icon. app.json's
 * launch screen is `bg` too, so launch runs into the lock.
 */
export const brandColors = {
  bg: '#123f37',
  mint: '#7bc0a0',
  ivory: '#f9f3e9',
  /** Small print on `bg`. */
  soft: '#b4d3c6',
  onMint: '#0c2f28',
};

/** One-off colours that don't earn a Palette slot. */
export const extraColors: Record<Scheme, { violet: string; iconCutout: string }> = {
  dark: {
    violet: '#b48ce0', // 5th asset class on the allocation bar
    iconCutout: 'rgba(0,0,0,0.45)', // dots punched out of a filled tab icon
  },
  light: {
    violet: '#7a4fb0',
    iconCutout: 'rgba(255,255,255,0.75)',
  },
};

export const radius = { sm: 8, md: 12, lg: 16, xl: 20 };

export const space = (n: number) => n * 4;

/** Shared layout constants — keep screens on one rhythm. */
export const layout = {
  screenPad: 20,
  cardPad: 16,
  cardRadius: 16,
  /** Minimum touch target (Apple HIG). */
  minTouch: 44,
};

/** Durations in ms, plus spring / easing presets for reanimated. */
export const motion = {
  fast: 150,
  base: 250,
  slow: 400,
  spring: {
    /** Quick settle, no visible bounce: toggles, presses, selection. */
    snappy: { damping: 26, stiffness: 320, mass: 0.9 },
    /** Softer, a touch of life: sheets and cards moving into place. */
    gentle: { damping: 20, stiffness: 160, mass: 1 },
  },
  easing: {
    /** Entrances and value changes. */
    out: Easing.bezier(0.22, 1, 0.36, 1),
    /** On-screen moves that both start and stop. */
    inOut: Easing.bezier(0.65, 0, 0.35, 1),
  },
};

/**
 * Dynamic Type cap for hero/display numerals and screen titles. They are
 * already large, so past this they clip instead of getting more readable.
 * Body text is deliberately left uncapped.
 */
export const maxDisplayFontScale = 1.3;

const makeType = (colors: Palette) => ({
  /** Hero money numeral — net worth, portfolio value. */
  hero: {
    fontSize: 34,
    fontWeight: '800' as const,
    letterSpacing: -0.6,
    color: colors.text,
  },
  display: {
    fontSize: 28,
    fontWeight: '700' as const,
    letterSpacing: -0.4,
    color: colors.text,
  },
  h1: { fontSize: 22, fontWeight: '700' as const, color: colors.text },
  h2: { fontSize: 17, fontWeight: '600' as const, color: colors.text },
  body: { fontSize: 16, lineHeight: 21, color: colors.text },
  small: { fontSize: 13, lineHeight: 18, color: colors.textMuted },
  /** UPPERCASE 11pt letterspaced section label. */
  caption: {
    fontSize: 11,
    fontWeight: '600' as const,
    color: colors.textFaint,
    letterSpacing: 1,
    textTransform: 'uppercase' as const,
  },
  mono: { fontFamily: 'Courier', fontSize: 14, color: colors.text },
});

export type TypeScale = ReturnType<typeof makeType>;

export interface Theme {
  scheme: Scheme;
  colors: Palette;
  type: TypeScale;
}

// Built once so useTheme() returns a stable reference per scheme and is
// safe to list in hook dependency arrays.
const themes: Record<Scheme, Theme> = {
  dark: { scheme: 'dark', colors: darkColors, type: makeType(darkColors) },
  light: { scheme: 'light', colors: lightColors, type: makeType(lightColors) },
};

/** Active theme. Re-renders when iOS or the Appearance setting changes. */
export function useTheme(): Theme {
  const preference = useThemeStore((s) => s.preference);
  const system = useColorScheme();
  if (preference !== 'system') return themes[preference];
  return themes[system === 'light' ? 'light' : 'dark'];
}

type Styles = Record<string, ViewStyle | TextStyle | ImageStyle>;

/**
 * Theme-aware StyleSheet.create. Call at module level, use the returned
 * hook in the component:
 *
 *   const useStyles = makeStyles(({ colors }) => ({
 *     card: { backgroundColor: colors.surface },
 *   }));
 *
 * Each scheme's sheet is created on first use and then reused.
 */
export function makeStyles<const T extends Styles>(factory: (t: Theme) => T): () => T {
  const cache: Partial<Record<Scheme, T>> = {};
  return function useStyles() {
    const theme = useTheme();
    return (cache[theme.scheme] ??= StyleSheet.create(factory(theme)));
  };
}

export function formatCurrency(n: number | null | undefined): string {
  if (n == null || isNaN(n)) return '—';
  const sign = n < 0 ? '-' : '';
  const abs = Math.abs(n);
  return sign + '$' + abs.toLocaleString(undefined, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

/** Whole-dollar variant for hero numerals — cents are noise at 34pt. */
export function formatCurrencyWhole(n: number | null | undefined): string {
  if (n == null || isNaN(n)) return '—';
  const sign = n < 0 ? '-' : '';
  return sign + '$' + Math.round(Math.abs(n)).toLocaleString();
}

/** Explicit-sign variant for deltas: "+$1,234" / "−$1,234". */
export function formatDelta(n: number | null | undefined): string {
  if (n == null || isNaN(n)) return '—';
  const sign = n < 0 ? '−' : '+';
  return sign + '$' + Math.round(Math.abs(n)).toLocaleString();
}

export function formatDate(iso: string): string {
  // 'YYYY-MM-DD' → 'May 8'
  const [y, m, d] = iso.split('-').map((s) => parseInt(s, 10));
  if (!y || !m || !d) return iso;
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
                  'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return `${months[m - 1]} ${d}`;
}

function localIso(d: Date): string {
  const p = (x: number) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/**
 * Day label for transaction group headers: 'Today' / 'Yesterday' /
 * 'Mon, Jun 9'. Transaction dates are local-naive YYYY-MM-DD, so the
 * comparison uses the device's local calendar date, not UTC.
 */
export function formatDayLabel(iso: string): string {
  const now = new Date();
  if (iso === localIso(now)) return 'Today';
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  if (iso === localIso(yesterday)) return 'Yesterday';
  const [y, m, d] = iso.split('-').map((s) => parseInt(s, 10));
  if (!y || !m || !d) return iso;
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const dow = days[new Date(y, m - 1, d).getDay()];
  return `${dow}, ${formatDate(iso)}`;
}

export function formatRelative(iso: string | null): string {
  if (!iso) return 'never';
  // The laptop sends UTC without a zone, which JS would read as local time.
  const naive = /T\d/.test(iso) && !/(Z|[+-]\d{2}:?\d{2})$/i.test(iso);
  const t = new Date(naive ? `${iso}Z` : iso).getTime();
  if (isNaN(t)) return iso;
  const diffSec = Math.floor((Date.now() - t) / 1000);
  if (diffSec < 60) return 'just now';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  return `${Math.floor(diffSec / 86400)}d ago`;
}
