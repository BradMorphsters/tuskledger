/**
 * Haptics wrapper around expo-haptics.
 *
 * Same contract as alerts/notify.ts: a build made before the dependency
 * was added must behave exactly as before, so every call is a silent
 * no-op when the native module is missing. Calls are fire-and-forget:
 * nothing should ever wait on, or fail because of, a tap.
 *
 * The native module is probed with requireOptionalNativeModule BEFORE the
 * JS package is imported. try/catch around import() is not enough: when a
 * module throws while evaluating outside startup, Metro hands the error to
 * ErrorUtils.reportFatalError instead of rejecting the promise.
 */
import { requireOptionalNativeModule } from 'expo';

type HapticsModule = typeof import('expo-haptics');

let mod: HapticsModule | null | undefined;
let enabled = true;

async function load(): Promise<HapticsModule | null> {
  if (mod !== undefined) return mod;
  try {
    mod = requireOptionalNativeModule('ExpoHaptics')
      ? ((await import('expo-haptics')) as HapticsModule)
      : null;
  } catch {
    mod = null;
  }
  return mod;
}

function fire(play: (m: HapticsModule) => Promise<void>): void {
  if (!enabled) return;
  load()
    .then((m) => (m && enabled ? play(m) : undefined))
    .catch(() => {});
}

/** Global switch, driven by the Settings toggle (see privacy/store.ts). */
export function setHapticsEnabled(on: boolean): void {
  enabled = on;
}

export const haptic = {
  /** Moving between discrete values: segmented controls, chart scrubbing. */
  selection: () => fire((m) => m.selectionAsync()),
  /** Ordinary taps that do something. */
  light: () => fire((m) => m.impactAsync(m.ImpactFeedbackStyle.Light)),
  /** Heavier moments: a sheet snapping open, pull-to-refresh engaging. */
  medium: () => fire((m) => m.impactAsync(m.ImpactFeedbackStyle.Medium)),
  success: () => fire((m) => m.notificationAsync(m.NotificationFeedbackType.Success)),
  warning: () => fire((m) => m.notificationAsync(m.NotificationFeedbackType.Warning)),
  error: () => fire((m) => m.notificationAsync(m.NotificationFeedbackType.Error)),
};
