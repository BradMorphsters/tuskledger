/**
 * Appearance preference: follow iOS, or force light / dark.
 *
 * Persisted in SecureStore like the demo-mode flag (a tiny setting that
 * must survive restarts and a mirror wipe, so it stays out of SQLite).
 * It is a device preference, not pairing state, so unpairing keeps it.
 *
 * theme.ts turns this into a concrete scheme; screens should call
 * useTheme() / makeStyles() rather than read the preference directly.
 */
import { create } from 'zustand';
import type { ThemePreference } from '../theme';
import { getItem, setItem } from './keychain';

const KEY_THEME = 'tuskledger_theme_preference';

interface ThemeState {
  preference: ThemePreference;
  /** Applies immediately; the write to SecureStore is best-effort. */
  setPreference(preference: ThemePreference): void;
}

export const useThemeStore = create<ThemeState>((set) => ({
  preference: 'system',
  setPreference: (preference) => {
    set({ preference });
    setItem(KEY_THEME, preference).catch(() => {
      // Keychain hiccup: the choice still holds for this session.
    });
  },
}));

/** Read the persisted preference once (App.tsx calls this on launch). */
export async function hydrateThemePreference(): Promise<void> {
  try {
    const raw = await getItem(KEY_THEME);
    if (raw === 'light' || raw === 'dark' || raw === 'system') {
      useThemeStore.setState({ preference: raw });
    }
  } catch {
    // Leave the default ('system').
  }
}
