/**
 * Top-of-screen banner shown when the local data is concerning.
 *
 * Three concerning states (in priority order):
 *   1. We've never synced — first-launch or after "Resync from scratch."
 *   2. Sync is failing right now (status === 'offline' or 'error').
 *   3. Last successful sync was a long time ago (≥ STALE_THRESHOLD_MS).
 *
 * Why a banner and not a modal: a modal blocks the user from looking
 * at their (cached) data. The data is still useful — just slightly
 * old. The banner says "fyi" without getting in the way, and tapping
 * it triggers a resync. Styling is a soft tinted card (amber/red wash)
 * rather than a hard-bordered alert — informative, not jarring.
 */
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { syncNow, useSyncStore } from '../sync/manager';
import { formatRelative, layout, radius, space, useTheme } from '../theme';

// 4 hours rather than 1: overnight background sync can lapse by ~8 h, and
// foreground rediscovery + resync takes up to ~8 s after the app opens.
// A 1 h threshold false-flashes the banner almost every morning; 4 h keeps
// it quiet during normal use while still catching genuinely stale data.
const STALE_THRESHOLD_MS = 4 * 60 * 60 * 1000; // 4 hours

export default function StaleBanner() {
  const { colors, type } = useTheme();
  const status = useSyncStore((s) => s.status);
  const lastSyncedAt = useSyncStore((s) => s.lastSyncedAt);
  const lastError = useSyncStore((s) => s.lastError);

  // Pick a state. Order matters — explicit failures win over silence.
  let mode: 'offline' | 'error' | 'never' | 'stale' | null = null;
  if (status === 'offline') mode = 'offline';
  else if (status === 'error') mode = 'error';
  else if (!lastSyncedAt) mode = 'never';
  else if (Date.now() - new Date(lastSyncedAt).getTime() > STALE_THRESHOLD_MS) {
    mode = 'stale';
  }

  if (mode === null) return null;

  let title: string;
  let detail: string;
  let tone: string;
  let toneBg: string;
  switch (mode) {
    case 'offline':
      title = "Can't reach your laptop";
      detail = lastSyncedAt
        ? `Showing data from ${formatRelative(lastSyncedAt)}. Away from home, check that Tailscale is on.`
        : 'No connection yet — make sure the laptop is on, and on the same Wi-Fi or Tailscale.';
      tone = colors.warning;
      toneBg = colors.warningBg;
      break;
    case 'error':
      title = 'Sync error';
      detail = lastError || 'Something went wrong on the last sync. Tap to retry.';
      tone = colors.expense;
      toneBg = colors.expenseBg;
      break;
    case 'never':
      title = 'Not synced yet';
      detail = 'Tap to pull your finances from the laptop.';
      tone = colors.warning;
      toneBg = colors.warningBg;
      break;
    case 'stale':
      title = 'Data is a bit old';
      detail = `Last synced ${formatRelative(lastSyncedAt)}. Tap to refresh.`;
      tone = colors.warning;
      toneBg = colors.warningBg;
      break;
  }

  return (
    <Pressable
      onPress={() => syncNow()}
      accessibilityRole="button"
      accessibilityLabel={`${title}. ${detail}`}
      style={({ pressed }) => [
        styles.wrap,
        { backgroundColor: toneBg },
        pressed && { opacity: 0.7 },
      ]}>
      <View style={[styles.dot, { backgroundColor: tone }]} />
      <View style={{ flex: 1 }}>
        <Text style={[styles.title, { color: tone }]}>{title}</Text>
        <Text style={[type.small, { marginTop: 2 }]}>{detail}</Text>
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  wrap: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space(3),
    marginHorizontal: layout.screenPad,
    marginTop: space(2),
    padding: space(3.5),
    borderRadius: radius.md,
    minHeight: layout.minTouch,
  },
  title: {
    fontSize: 14,
    fontWeight: '600',
  },
  dot: {
    width: 8,
    height: 8,
    borderRadius: 4,
  },
});
