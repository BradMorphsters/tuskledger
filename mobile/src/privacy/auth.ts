/**
 * Thin wrapper over expo-local-authentication (Face ID / Touch ID, with
 * the device passcode as fallback).
 *
 * Never throws. When the native module is missing, every export says so
 * instead of failing. See haptics.ts for why the native module is probed
 * before the JS package is imported.
 */
import { requireOptionalNativeModule } from 'expo';

type LocalAuthModule = typeof import('expo-local-authentication');

export type BiometricKind = 'face' | 'touch' | 'none';

export interface BiometricSupport {
  /** This build and this device can do biometrics (and the user allows it). */
  available: boolean;
  /** At least one face or finger is enrolled. */
  enrolled: boolean;
  kind: BiometricKind;
}

export interface AuthResult {
  ok: boolean;
  /** Error code; turn it into words with authErrorMessage() in policy.ts. */
  error?: string;
}

let mod: LocalAuthModule | null | undefined;
let inFlight = false;

async function load(): Promise<LocalAuthModule | null> {
  if (mod !== undefined) return mod;
  try {
    mod = authModulePresent()
      ? ((await import('expo-local-authentication')) as LocalAuthModule)
      : null;
  } catch {
    mod = null;
  }
  return mod;
}

/** False in builds made before the dependency was added. */
export function authModulePresent(): boolean {
  try {
    return requireOptionalNativeModule('ExpoLocalAuthentication') != null;
  } catch {
    return false;
  }
}

export async function getBiometricSupport(): Promise<BiometricSupport> {
  const none: BiometricSupport = { available: false, enrolled: false, kind: 'none' };
  const m = await load();
  if (!m) return none;
  try {
    const [available, enrolled, types] = await Promise.all([
      m.hasHardwareAsync(),
      m.isEnrolledAsync(),
      m.supportedAuthenticationTypesAsync(),
    ]);
    const kind: BiometricKind = types.includes(m.AuthenticationType.FACIAL_RECOGNITION)
      ? 'face'
      : types.includes(m.AuthenticationType.FINGERPRINT)
        ? 'touch'
        : 'none';
    return { available, enrolled, kind };
  } catch {
    return none;
  }
}

/**
 * Raise the system sheet. The passcode fallback stays on deliberately:
 * it is what keeps a failed or removed Face ID from locking the user out.
 */
export async function authenticate(reason: string): Promise<AuthResult> {
  if (inFlight) return { ok: false, error: 'busy' };
  inFlight = true;
  try {
    const m = await load();
    if (!m) return { ok: false, error: 'unavailable' };
    const r = await m.authenticateAsync({
      promptMessage: reason,
      cancelLabel: 'Cancel',
      disableDeviceFallback: false,
    });
    return r.success ? { ok: true } : { ok: false, error: r.error };
  } catch {
    return { ok: false, error: 'unknown' };
  } finally {
    inFlight = false;
  }
}
