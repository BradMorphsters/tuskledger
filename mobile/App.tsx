/**
 * Root component: decides PairingScreen vs. RootNavigator based on
 * whether a device token is present, kicks off the sync engine, and
 * handles re-pair when the laptop revokes the token (status =
 * 'unauthed' triggers a return to the pairing flow).
 */
// MUST be the very first import (or near it). react-native-screens@4
// under Fabric/new-arch has a prop-type bug in its <Suspender> wrapper
// that throws "expected boolean got string" when React Navigation v7
// mounts a tab. Forcing native screens OFF makes React Navigation fall
// back to plain JS Views, sidesteps the bug. Trade-off is a small perf
// hit on tab switches — fine for v1, revisit when react-native-screens
// patches the issue upstream.
import { enableScreens } from 'react-native-screens';
enableScreens(false);

import {
  DarkTheme,
  DefaultTheme,
  NavigationContainer,
  createNavigationContainerRef,
  type NavigationState,
} from '@react-navigation/native';
import { StatusBar } from 'expo-status-bar';
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { ActivityIndicator, AppState, View } from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { onAlertTap } from './src/alerts/notify';
import type { RootTabParamList } from './src/navigation/types';
import RootNavigator from './src/navigation/RootNavigator';
import PairingScreen from './src/screens/PairingScreen';
import { hydrateFlags } from './src/ask/flags';
import { hydrateDocs } from './src/docs/store';
import { hydrateInsights } from './src/insights/store';
import { hydratePrivacy, LockGate, PrivacyShield, usePrivacyStore } from './src/privacy';
import { hydrateDemoMode } from './src/state/appStore';
import { hydrateThemePreference } from './src/state/themeStore';
import { forgetClosedRoutes } from './src/state/viewStore';
import {
  hydrateLastSyncedAt,
  startPeriodicSync,
  stopPeriodicSync,
  syncNow,
  useSyncStore,
} from './src/sync/manager';
import { setBackgroundRefresh } from './src/sync/background';
import { rediscoverIfNeeded } from './src/sync/discover';
import { loadPairedHost, loadToken } from './src/sync/storage';
import { useTheme, type Theme } from './src/theme';

// React Navigation v7 themes require a `fonts` object in addition to
// `dark` + `colors`. Spreading from the library's own DarkTheme /
// DefaultTheme inherits the fonts shape — passing a v6-shaped theme to
// v7 crashes deep inside the Animated screen wrapper with a confusing
// "expected boolean got string" error from Fabric.
function navThemeFor({ scheme, colors }: Theme) {
  const base = scheme === 'dark' ? DarkTheme : DefaultTheme;
  return {
    ...base,
    colors: {
      ...base.colors,
      background: colors.bg,
      card: colors.surface,
      border: colors.border,
      text: colors.text,
      primary: colors.accent,
      notification: colors.expense,
    },
  };
}

const navRef = createNavigationContainerRef<RootTabParamList>();

/**
 * Reads the saved state when it mounts, not when App last rendered: an
 * unlock re-renders LockGate alone, with whatever element App made before.
 */
function PairedApp({ navState, theme, onUnpaired }: {
  navState: RefObject<NavigationState | undefined>;
  theme: ReturnType<typeof navThemeFor>;
  onUnpaired: () => void;
}) {
  const [initial] = useState(() => navState.current);
  // Mounted only while unlocked, so a tapped alert waits for Face ID.
  const [ready, setReady] = useState(false);
  useEffect(() => {
    if (!ready) return;
    return onAlertTap((kind) => {
      if (kind === 'order-waiting') navRef.navigate('TradingTab', { screen: 'AgentTrading' });
    });
  }, [ready]);
  return (
    <NavigationContainer
      ref={navRef}
      onReady={() => setReady(true)}
      theme={theme}
      initialState={initial}
      onStateChange={(s) => {
        navState.current = s;
        forgetClosedRoutes(s);
      }}>
      <RootNavigator onUnpaired={onUnpaired} />
    </NavigationContainer>
  );
}

export default function App() {
  const [paired, setPaired] = useState<boolean | null>(null);
  const status = useSyncStore((s) => s.status);
  const privacyReady = usePrivacyStore((s) => s.hydrated);
  // Locking unmounts the navigator. Its state, including every tab's
  // stack, lives up here so that an unlock returns to the same screen.
  const navState = useRef<NavigationState | undefined>(undefined);
  const theme = useTheme();
  const { colors, scheme } = theme;
  const navTheme = useMemo(() => navThemeFor(theme), [theme]);

  // 'unauthed' means the laptop revoked the token mid-session — bounce
  // back to pairing so the user can sort it out without restarting.
  useEffect(() => {
    if (status === 'unauthed') setPaired(false);
  }, [status]);

  // A new pairing starts on the first tab.
  useEffect(() => {
    if (paired !== null) setBackgroundRefresh(paired);
    if (!paired) navState.current = undefined;
  }, [paired]);

  // Initial pairing check + first sync. Also hydrates the demo-mode
  // flag into the app store once, so SyncBadge & co. never have to
  // poll SecureStore.
  useEffect(() => {
    (async () => {
      // Decides whether to lock; the spinner below stays up until it has.
      hydratePrivacy();
      hydrateDemoMode();
      // Joined below so the first real screen paints in the chosen theme.
      const themeReady = hydrateThemePreference();
      // Restore the last-synced timestamp from SQLite so the staleness
      // banner works across cold launches instead of always showing
      // "Not synced yet" until the first sync of the session lands.
      hydrateLastSyncedAt();
      // Cached safe-to-spend + weekly digest from the last sync, so the
      // Home cards render immediately (and offline).
      hydrateInsights();
      hydrateDocs();
      hydrateFlags();
      const [host, token] = await Promise.all([loadPairedHost(), loadToken(), themeReady]);
      const isPaired = !!(host && token);
      setPaired(isPaired);
      if (isPaired) {
        // Don't await — let the UI render and let the sync surface
        // through the sync badge.
        syncNow();
        startPeriodicSync();
      }
    })();
    return () => stopPeriodicSync();
  }, []);

  // Foreground re-sync. iOS suspends RN timers when the app is
  // backgrounded; sync on return rather than relying on whatever
  // partial timer state survived.
  //
  // Rediscovery first: if the laptop's IP changed while we were away
  // (DHCP lease, network swap), the cached baseUrl is wrong. Bonjour
  // browse re-locates it before sync runs, so we don't show a phantom
  // "Offline" for what's actually a stale-IP problem.
  useEffect(() => {
    const sub = AppState.addEventListener('change', async (s) => {
      if (s === 'active' && paired) {
        await rediscoverIfNeeded().catch(() => {});
        syncNow();
      }
    });
    return () => sub.remove();
  }, [paired]);

  const onPaired = useCallback(() => {
    setPaired(true);
    startPeriodicSync();
  }, []);

  const onUnpaired = useCallback(() => {
    stopPeriodicSync();
    setPaired(false);
  }, []);

  // No figure may show before we know whether the app is locked.
  if (paired === null || !privacyReady) {
    return (
      <View style={{ flex: 1, backgroundColor: colors.bg, alignItems: 'center', justifyContent: 'center' }}>
        <ActivityIndicator color={colors.textMuted} />
      </View>
    );
  }

  return (
    <GestureHandlerRootView style={{ flex: 1, backgroundColor: colors.bg }}>
      <SafeAreaProvider>
        <StatusBar style={scheme === 'dark' ? 'light' : 'dark'} />
        <LockGate>
          {!paired ? (
            <PairingScreen onPaired={onPaired} />
          ) : (
            <PairedApp navState={navState} theme={navTheme} onUnpaired={onUnpaired} />
          )}
        </LockGate>
        {/* After the gate, never inside it: it has to cover the lock too. */}
        <PrivacyShield />
      </SafeAreaProvider>
    </GestureHandlerRootView>
  );
}
