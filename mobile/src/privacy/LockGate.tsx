/**
 * Wraps the app. While locked (or while we don't yet know), the children
 * are not rendered at all, so no figure exists in the view tree. The cost
 * is that screens remount after an unlock; App.tsx keeps the selected tab.
 *
 * AppState notes. Only `background` stamps a leave time. The Face ID
 * sheet, Control Center and incoming calls make the app `inactive` and
 * then `active`, and none of those may re-lock or re-prompt.
 */
import { ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { AccessibilityInfo, AppState, Pressable, StyleSheet, Text } from 'react-native';
import { haptic } from '../haptics';
import { brandColors, layout, radius, space } from '../theme';
import { authenticate } from './auth';
import BrandCover from './BrandCover';
import {
  authErrorMessage,
  INITIAL_PROMPT,
  promptBackgrounded,
  promptFinished,
  promptStarted,
  shouldAutoPrompt,
} from './policy';
import { hydratePrivacy, noteBackgrounded, noteForegrounded, usePrivacyStore } from './store';

export default function LockGate({ children }: { children: ReactNode }) {
  const hydrated = usePrivacyStore((s) => s.hydrated);
  const locked = usePrivacyStore((s) => s.locked);

  useEffect(() => {
    hydratePrivacy();
    const sub = AppState.addEventListener('change', (s) => {
      if (s === 'background') noteBackgrounded();
      else noteForegrounded();
    });
    return () => sub.remove();
  }, []);

  if (!hydrated) return <BrandCover />;
  if (locked) return <LockScreen />;
  return <>{children}</>;
}

function LockScreen() {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  // A ref, not state: AppState events and auth results can land between
  // renders, and each decision has to see the previous one.
  const prompt = useRef(INITIAL_PROMPT);
  const mounted = useRef(true);

  const tryUnlock = useCallback(async () => {
    if (prompt.current.inFlight) return;
    prompt.current = promptStarted(prompt.current);
    setBusy(true);
    setMessage(null);
    const r = await authenticate('Unlock Tusk Ledger');
    prompt.current = promptFinished(prompt.current, r.error);
    if (!mounted.current) return;
    if (r.ok) {
      haptic.success();
      usePrivacyStore.getState().unlock();
      return;
    }
    setBusy(false);
    if (shouldAutoPrompt(prompt.current, AppState.currentState === 'active')) {
      tryUnlock();
      return;
    }
    const text = authErrorMessage(r.error);
    setMessage(text);
    AccessibilityInfo.announceForAccessibility(text);
  }, []);

  useEffect(() => {
    mounted.current = true;
    const autoPrompt = () => {
      if (shouldAutoPrompt(prompt.current, AppState.currentState === 'active')) tryUnlock();
    };
    const sub = AppState.addEventListener('change', (s) => {
      if (s === 'background') prompt.current = promptBackgrounded(prompt.current);
      else autoPrompt();
    });
    // `active` may already have fired before this screen mounted.
    autoPrompt();
    return () => {
      mounted.current = false;
      sub.remove();
    };
  }, [tryUnlock]);

  return (
    <BrandCover
      footer={
        <>
          <Text style={styles.message} accessibilityLiveRegion="polite">
            {message ?? 'Locked to keep your finances private.'}
          </Text>
          <Pressable
            style={({ pressed }) => [styles.button, { opacity: busy ? 0.5 : pressed ? 0.8 : 1 }]}
            accessibilityRole="button"
            accessibilityState={{ disabled: busy, busy }}
            disabled={busy}
            onPress={tryUnlock}>
            <Text style={styles.buttonText}>Unlock</Text>
          </Pressable>
        </>
      }
    />
  );
}

const styles = StyleSheet.create({
  message: {
    fontSize: 13,
    lineHeight: 18,
    color: brandColors.soft,
    textAlign: 'center',
    marginBottom: space(4),
  },
  button: {
    alignSelf: 'stretch',
    minHeight: layout.minTouch + 6,
    borderRadius: radius.md,
    backgroundColor: brandColors.mint,
    alignItems: 'center',
    justifyContent: 'center',
  },
  buttonText: { fontSize: 16, fontWeight: '700', color: brandColors.onMint },
});
