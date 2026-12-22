/**
 * Covers the app with an opaque branded screen whenever it isn't active,
 * so the picture iOS takes for the app switcher holds no figures.
 *
 * Opaque rather than blurred: large numerals stay readable through a blur.
 * No animation: the picture may be taken before a fade would finish.
 *
 * Drawn twice on iOS. An RN <Modal> (the transaction sheet) is a separate
 * view controller presented above the root view, so a plain absolute-fill
 * view would sit underneath it. FullWindowOverlay attaches to the window
 * itself and lands on top because it is mounted only when needed. The
 * plain copy is the fallback.
 */
import { useEffect, useState, useSyncExternalStore } from 'react';
import { AppState, Platform, StyleSheet, View } from 'react-native';
import { FullWindowOverlay } from 'react-native-screens';
import BrandCover from './BrandCover';
import { usePrivacyStore } from './store';

/** Long enough for an open sheet to finish sliding away behind the lock. */
const LOCK_SETTLE_MS = 400;

// An external store rather than useState: React flushes these updates
// synchronously, so the shield isn't queued behind other rendering, and on
// return it leaves in the same commit in which the lock appears.
const subscribe = (onChange: () => void) => {
  const sub = AppState.addEventListener('change', onChange);
  return () => sub.remove();
};
const isAway = () =>
  AppState.currentState === 'inactive' || AppState.currentState === 'background';

export default function PrivacyShield() {
  const away = useSyncExternalStore(subscribe, isAway);
  const locked = usePrivacyStore((s) => s.locked);

  // Returning to a locked app unmounts the screens, but a sheet that was
  // open animates out over the lock, figures and all. Stay up until it has.
  const [settling, setSettling] = useState(false);
  useEffect(() => {
    if (away) {
      setSettling(true);
      return;
    }
    const t = setTimeout(() => setSettling(false), LOCK_SETTLE_MS);
    return () => clearTimeout(t);
  }, [away]);

  if (!away && !(locked && settling)) return null;
  return (
    <>
      <View style={styles.fill}>
        <BrandCover />
      </View>
      {Platform.OS === 'ios' ? (
        <FullWindowOverlay>
          <View style={StyleSheet.absoluteFill}>
            <BrandCover />
          </View>
        </FullWindowOverlay>
      ) : null}
    </>
  );
}

const styles = StyleSheet.create({
  fill: { ...StyleSheet.absoluteFillObject, zIndex: 9999, elevation: 9999 },
});
