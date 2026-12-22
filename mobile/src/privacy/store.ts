/**
 * Privacy settings and the current lock state.
 *
 * Settings persist in SecureStore, hydrated once at launch like demo mode
 * in state/appStore.ts. Unlike demo mode, launch must WAIT for this one:
 * until `hydrated` is true nobody knows whether figures may be shown.
 *
 * Failure rule: if a stored value can't be read, assume the private answer
 * for this session, and don't write that guess back.
 *
 * iOS keeps Keychain items when an app is deleted, so a reinstall can come
 * back with the lock already on. The passcode fallback opens it.
 */
import { create } from 'zustand';
import { setHapticsEnabled as applyHaptics } from '../haptics';
import { getItem, setItem } from '../state/keychain';
import { authenticate, authModulePresent, getBiometricSupport } from './auth';
import { authErrorMessage, DEFAULT_GRACE_MS, parseGraceMs, shouldLockOnForeground } from './policy';

const KEY_LOCK = 'tuskledger_privacy_lock';
const KEY_GRACE = 'tuskledger_privacy_grace_ms';
const KEY_HIDE = 'tuskledger_privacy_hide_amounts';
const KEY_HAPTICS = 'tuskledger_haptics';

interface PrivacyState {
  /** False until hydratePrivacy() settles. Show no figures before then. */
  hydrated: boolean;
  lockEnabled: boolean;
  graceMs: number;
  hideAmounts: boolean;
  hapticsEnabled: boolean;
  locked: boolean;
  /**
   * Each setter resolves false when the value couldn't be saved. This one
   * is the raw write; Settings should call changeLock(), which
   * authenticates first.
   */
  setLockEnabled(on: boolean): Promise<boolean>;
  setGraceMs(ms: number): Promise<boolean>;
  setHideAmounts(on: boolean): Promise<boolean>;
  setHapticsEnabled(on: boolean): Promise<boolean>;
  unlock(): void;
}

/** When the app last went to the background; null = it hasn't since unlock. */
let backgroundedAtMs: number | null = null;

async function save(key: string, value: string): Promise<boolean> {
  try {
    await setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

const onOff = (on: boolean) => (on ? 'on' : 'off');

export const usePrivacyStore = create<PrivacyState>((set) => ({
  hydrated: false,
  lockEnabled: false,
  graceMs: DEFAULT_GRACE_MS,
  hideAmounts: false,
  hapticsEnabled: true,
  locked: false,
  // Saved before it takes effect: a lock that silently vanishes on the
  // next launch is worse than one that refuses to turn on.
  setLockEnabled: async (lockEnabled) => {
    if (!(await save(KEY_LOCK, onOff(lockEnabled)))) return false;
    set(lockEnabled ? { lockEnabled } : { lockEnabled, locked: false });
    return true;
  },
  setGraceMs: (ms) => {
    const graceMs = parseGraceMs(String(ms));
    set({ graceMs });
    return save(KEY_GRACE, String(graceMs));
  },
  setHideAmounts: (hideAmounts) => {
    set({ hideAmounts });
    return save(KEY_HIDE, onOff(hideAmounts));
  },
  setHapticsEnabled: (hapticsEnabled) => {
    applyHaptics(hapticsEnabled);
    set({ hapticsEnabled });
    return save(KEY_HAPTICS, onOff(hapticsEnabled));
  },
  unlock: () => {
    // The owner just proved themselves. Dropping the stamp also means a
    // background blip caused by the auth sheet can't re-lock on return.
    backgroundedAtMs = null;
    set({ locked: false });
  },
}));

/** True while money should be masked. */
export function useHideAmounts(): boolean {
  return usePrivacyStore((s) => s.hideAmounts);
}

/** `undefined` = the Keychain failed twice (distinct from null = never set). */
async function read(key: string): Promise<string | null | undefined> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return await getItem(key);
    } catch {
      if (attempt === 0) await new Promise((r) => setTimeout(r, 150));
    }
  }
  return undefined;
}

let hydration: Promise<void> | null = null;

/** Load settings and decide the launch lock. Safe to call repeatedly. */
export function hydratePrivacy(): Promise<void> {
  hydration ??= (async () => {
    const [lock, grace, hide, haptics] = await Promise.all([
      read(KEY_LOCK), read(KEY_GRACE), read(KEY_HIDE), read(KEY_HAPTICS),
    ]);
    const lockEnabled = lock === 'on' || lock === undefined;
    const hapticsEnabled = haptics !== 'off';
    applyHaptics(hapticsEnabled);
    usePrivacyStore.setState({
      hydrated: true,
      lockEnabled,
      graceMs: parseGraceMs(grace),
      hideAmounts: hide === 'on' || hide === undefined,
      hapticsEnabled,
      // Without the native module nothing could ever open the lock, so a
      // build that lacks it doesn't lock. That is fixed at build time; it
      // isn't something a person holding the phone can bring about.
      locked: authModulePresent() && shouldLockOnForeground({
        lockEnabled, backgroundedAtMs: null, nowMs: Date.now(), graceMs: 0,
      }),
    });
  })();
  return hydration;
}

/** App reached `background`. `inactive` must not call this. */
export function noteBackgrounded(nowMs = Date.now()): void {
  const s = usePrivacyStore.getState();
  if (s.hydrated && !s.locked) backgroundedAtMs = nowMs;
}

/** App came back. No-op unless it really was in the background. */
export function noteForegrounded(nowMs = Date.now()): void {
  if (backgroundedAtMs === null) return;
  const { lockEnabled, graceMs } = usePrivacyStore.getState();
  const lock = authModulePresent()
    && shouldLockOnForeground({ lockEnabled, backgroundedAtMs, nowMs, graceMs });
  backgroundedAtMs = null;
  if (lock) usePrivacyStore.setState({ locked: true });
}

export interface ChangeLockResult {
  ok: boolean;
  /** Ready to show the user. Absent when they simply cancelled. */
  message?: string;
}

/** Why this phone can't use the lock right now, ready to show; null = it can. */
export async function lockUnavailableReason(): Promise<string | null> {
  if (!authModulePresent()) {
    return 'Update Tusk Ledger to use the app lock. This version was built without Face ID support.';
  }
  const support = await getBiometricSupport();
  if (!support.available) {
    return "Face ID isn't available to Tusk Ledger. Check that it's allowed for this app in iPhone Settings, then try again.";
  }
  if (!support.enrolled) {
    return 'Set up Face ID or Touch ID in iPhone Settings first, then turn this on.';
  }
  return null;
}

/**
 * The Settings toggle: confirm identity, then flip the lock. Turning it on
 * is refused unless this phone can demonstrably open it again.
 */
export async function changeLock(on: boolean): Promise<ChangeLockResult> {
  if (on) {
    const reason = await lockUnavailableReason();
    if (reason) return { ok: false, message: reason };
  }
  const auth = await authenticate(on ? 'Turn on the app lock' : 'Turn off the app lock');
  // A build without the module can't lock, so let the dead setting go.
  const inert = !on && auth.error === 'unavailable';
  if (!auth.ok && !inert) {
    if (auth.error === 'user_cancel' || auth.error === 'system_cancel' || auth.error === 'app_cancel' || auth.error === 'busy') {
      return { ok: false };
    }
    return {
      ok: false,
      message: auth.error === 'passcode_not_set'
        ? authErrorMessage(auth.error)
        : "We couldn't confirm it's you, so nothing changed.",
    };
  }
  backgroundedAtMs = null;
  return (await usePrivacyStore.getState().setLockEnabled(on))
    ? { ok: true }
    : { ok: false, message: "Couldn't save that setting. Nothing changed." };
}
