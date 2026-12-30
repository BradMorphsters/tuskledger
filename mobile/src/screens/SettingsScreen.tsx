/**
 * Settings — the diagnostic + power-user screen, iOS-grouped style:
 * rounded section cards of rows (label left, value/control right).
 *
 * Surfaces the things that go wrong:
 *   - Which laptop am I paired with, and is it reachable?
 *   - When did I last sync, and what was the error if I haven't?
 *   - Wipe local data and re-pair when something's stuck.
 *
 * Deliberately read-only beyond the actions listed here. We don't
 * edit transactions, categories, budgets, etc. from the phone — that's
 * what the laptop is for. The phone is a window, not a workshop.
 * (See feedback_phone_no_writes memory.)
 */
import { ReactNode, useEffect, useState } from 'react';
import {
  Alert,
  Pressable,
  StyleSheet,
  Switch,
  Text,
  View,
} from 'react-native';
import appJson from '../../app.json';
import Card from '../components/Card';
import Screen from '../components/Screen';
import SectionHeader from '../components/SectionHeader';
import { resetMirror } from '../db/sqlite';
import { haptic } from '../haptics';
import { changeLock, GRACE_OPTIONS, lockUnavailableReason, usePrivacyStore } from '../privacy';
import { useAppStore } from '../state/appStore';
import { useThemeStore } from '../state/themeStore';
import { fetchManifest } from '../sync/api';
import { findLaptop, forgetMiss, laptopAnswers } from '../sync/connect';
import { syncNow, useSyncStore } from '../sync/manager';
import {
  clearAllPairing,
  clearCursor,
  loadCursor,
  loadDemoMode,
  loadPairedHost,
  setDemoMode,
} from '../sync/storage';
import type { PairedHost } from '../sync/types';
import { clearSnapshot, publishSnapshot } from '../widget/snapshot';
import { clearInsights } from '../insights/store';
import { wantFreshDocs } from '../docs/store';
import { clearFlags, flushFlags, useFlagsStore } from '../ask/flags';
import { alertsEnabled, clearAlertLedger, orderAlertsEnabled, setAlertsEnabled, setOrderAlertsEnabled } from '../alerts/scheduler';
import { notificationsAvailable, permissionStatus, requestPermission } from '../alerts/notify';
import {
  formatRelative,
  layout,
  makeStyles,
  type Palette,
  radius,
  space,
  type ThemePreference,
  useTheme,
} from '../theme';

const APPEARANCE: { key: ThemePreference; label: string }[] = [
  { key: 'system', label: 'System' },
  { key: 'light', label: 'Light' },
  { key: 'dark', label: 'Dark' },
];

interface Props {
  onUnpaired: () => void;
}

export default function SettingsScreen({ onUnpaired }: Props) {
  const { colors, type } = useTheme();
  const styles = useStyles();
  const status = useSyncStore((s) => s.status);
  const lastSyncedAt = useSyncStore((s) => s.lastSyncedAt);
  const lastError = useSyncStore((s) => s.lastError);
  const setDemoModeGlobal = useAppStore((s) => s.setDemoMode);
  const themePreference = useThemeStore((s) => s.preference);
  const setThemePreference = useThemeStore((s) => s.setPreference);
  const [host, setHost] = useState<PairedHost | null>(null);
  const [address, setAddress] = useState<string | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [hostnameLive, setHostnameLive] = useState<string | null>(null);
  const [demoMode, setDemoModeLocal] = useState<boolean>(false);
  const [demoAvailable, setDemoAvailable] = useState<boolean>(true);
  const flagsPending = useFlagsStore((s) => s.pending);
  const flagsSent = useFlagsStore((s) => s.sent);
  const [alertsOn, setAlertsOn] = useState<boolean>(false);
  const [ordersOn, setOrdersOn] = useState<boolean>(false);
  const [alertsSupported, setAlertsSupported] = useState<boolean>(true);
  const [alertsDenied, setAlertsDenied] = useState<boolean>(false);

  // Alerts opt-in state lives in the SQLite meta table; the OS permission
  // is read separately so a revoked permission shows as "denied" even
  // when the switch is on.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const [on, orders, available, perm] = await Promise.all([
        alertsEnabled(),
        orderAlertsEnabled(),
        notificationsAvailable(),
        permissionStatus(),
      ]);
      if (cancelled) return;
      setAlertsOn(on);
      setOrdersOn(orders);
      setAlertsSupported(available);
      setAlertsDenied(perm === 'denied');
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  async function handleToggleAlerts(on: boolean, set = setAlertsOn, save = setAlertsEnabled) {
    if (on) {
      const granted = await requestPermission();
      if (!granted) {
        setAlertsDenied(true);
        set(false);
        await save(false);
        Alert.alert(
          'Notifications are off',
          'Allow notifications for Tusk Ledger in iOS Settings to get alerts.',
        );
        return;
      }
      setAlertsDenied(false);
    }
    set(on);
    await save(on);
  }

  // One effect, one manifest fetch. The previous version split this
  // into two effects — the second keyed on host?.baseUrl, which ran
  // once with host=null and again when the first effect's load landed,
  // double-fetching the manifest and racing the hostId backfill.
  // Loading storage first, then fetching the manifest once with the
  // freshly-loaded host in hand, removes the race entirely.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const [h, c, d] = await Promise.all([
        loadPairedHost(),
        loadCursor(),
        loadDemoMode(),
      ]);
      if (cancelled) return;
      setHost(h);
      setCursor(c);
      setDemoModeLocal(d);
      try {
        const m = await fetchManifest();
        if (cancelled) return;
        setHostnameLive(m.hostname);
        // demo_available is a v2+ manifest field. Older backends omit
        // it — assume available so the toggle isn't hidden against an
        // older laptop that does support demo mode.
        setDemoAvailable(m.demo_available !== false);
        // fetchManifest saved what it learned (the Tailscale address).
        const known = await loadPairedHost();
        const using = known && (await findLaptop(known));
        if (cancelled) return;
        setHost(known);
        setAddress(using);
      } catch {
        // Manifest is best-effort — Settings should still render.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  /** Without the laptop there is nothing to put in its place, so keep it. */
  async function canReplaceCopy(): Promise<boolean> {
    forgetMiss();
    if (await laptopAnswers()) return true;
    Alert.alert("Can't reach your laptop", 'Nothing was changed. The copy on this phone is still here. Try again when the laptop can be reached.');
    return false;
  }

  async function handleResync() {
    Alert.alert(
      'Resync from scratch?',
      "Replaces the copy on this phone with a fresh one from your laptop. Doesn't change anything on the laptop.",
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Resync',
          style: 'destructive',
          onPress: async () => {
            if (!(await canReplaceCopy())) return;
            wantFreshDocs();
            await syncNow(true);
          },
        },
      ],
    );
  }

  function handleToggleDemo() {
    const turningOn = !demoMode;
    Alert.alert(
      turningOn ? 'Switch to demo mode?' : 'Switch back to real data?',
      turningOn
        ? "Wipes the local copy and replaces it with synthetic data from your laptop's demo database. Useful for screenshots — none of these numbers will be your real finances. You can switch back any time."
        : 'Wipes the synthetic data and pulls your real finances back in.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: turningOn ? 'Use demo data' : 'Use real data',
          onPress: async () => {
            if (!(await canReplaceCopy())) return;
            await setDemoMode(turningOn);
            setDemoModeLocal(turningOn);
            // Keep the app store in step so SyncBadge flips its DEMO
            // pill immediately instead of polling SecureStore.
            setDemoModeGlobal(turningOn);
            await resetMirror();
            await clearInsights();
            await clearCursor();
            await syncNow(true);
          },
        },
      ],
    );
  }

  async function handleUnpair() {
    Alert.alert(
      'Unpair this phone?',
      "Your local copy will be erased. Your laptop's data is unchanged. You can pair again any time.",
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Unpair',
          style: 'destructive',
          onPress: async () => {
            await clearAllPairing();
            await resetMirror();
            await clearInsights();
            await clearAlertLedger();
            await clearFlags();
            // Also clear the home-screen widget's snapshot so it stops
            // showing real balances after unpair.
            await clearSnapshot();
            onUnpaired();
          },
        },
      ],
    );
  }

  return (
    <Screen title="Settings" banner={false}>
      {/* ── Connection ──────────────────────────────────────────── */}
      <SectionHeader label="Connection" topGap={false} />
      <Card padded={false}>
        <Row label="Laptop" value={address ?? host?.baseUrl ?? '—'} first />
        <Row label="Name" value={hostnameLive ?? host?.hostname ?? '—'} />
        <Row label="Away from home" value={host?.remoteUrl ? 'Through Tailscale' : 'Not set up'} />
        <Row
          label="Status"
          value={prettyStatus(status)}
          dot={statusColor(status, colors)}
        />
        {lastError ? (
          <Text style={styles.errorText}>{lastError}</Text>
        ) : null}
        <Row label="Unpair this phone" onPress={handleUnpair} danger />
      </Card>

      {/* ── Sync ────────────────────────────────────────────────── */}
      <SectionHeader label="Sync" />
      <Card padded={false}>
        <Row label="Last synced" value={formatRelative(lastSyncedAt)} first />
        <Row
          label="Cursor"
          value={cursor ? cursor.slice(0, 19).replace('T', ' ') : '—'}
        />
        <Row label="Sync now" onPress={() => syncNow()} link />
        <Row label="Resync from scratch" onPress={handleResync} danger />
      </Card>
      <Text style={styles.helpNote}>
        Without the laptop, every screen keeps working from the copy on this phone, and Ask answers the
        common questions. New transactions, speaking to Ask and its harder questions need the laptop.
      </Text>

      {/* ── Appearance ──────────────────────────────────────────── */}
      <SectionHeader label="Appearance" />
      <Card padded={false}>
        <Row
          label="Theme"
          first
          control={
            <View style={styles.segments} accessibilityRole="radiogroup">
              {APPEARANCE.map((o) => {
                const selected = themePreference === o.key;
                return (
                  <Pressable
                    key={o.key}
                    onPress={() => {
                      haptic.selection();
                      setThemePreference(o.key);
                    }}
                    hitSlop={{ top: 8, bottom: 8 }}
                    accessibilityRole="radio"
                    accessibilityLabel={`${o.label} theme`}
                    accessibilityState={{ checked: selected }}
                    style={({ pressed }) => [
                      styles.segment,
                      selected && styles.segmentSelected,
                      pressed && { opacity: 0.7 },
                    ]}>
                    <Text style={[styles.segmentText, selected && styles.segmentTextSelected]}>
                      {o.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          }
        />
      </Card>

      <PrivacySection />

      {/* ── Display ─────────────────────────────────────────────── */}
      <SectionHeader label="Display" />
      <Card padded={false}>
        <Row
          label="Demo mode"
          first
          control={
            <Switch
              value={demoMode}
              onValueChange={demoAvailable ? handleToggleDemo : undefined}
              disabled={!demoAvailable}
              trackColor={{ true: colors.accent }}
              accessibilityLabel="Demo mode"
            />
          }
        />
      </Card>
      {demoMode ? (
        <Text style={styles.demoNote}>
          Demo mode is on. Numbers are synthetic Alex Carter data from the
          laptop's demo database — safe to share screenshots.
        </Text>
      ) : !demoAvailable ? (
        <Text style={styles.helpNote}>
          Demo mode isn't enabled on the paired laptop.
        </Text>
      ) : (
        <Text style={styles.helpNote}>
          Swaps in synthetic data for safe screenshots.
        </Text>
      )}

      {/* ── Alerts (local notifications, computed on the phone at sync) ── */}
      <SectionHeader label="Alerts" />
      <Card padded={false}>
        <Row
          label="Bill & budget alerts"
          first
          control={
            <Switch
              value={alertsOn}
              onValueChange={alertsSupported ? (on) => handleToggleAlerts(on) : undefined}
              disabled={!alertsSupported}
              trackColor={{ true: colors.accent }}
              accessibilityLabel="Bill and budget alerts"
            />
          }
        />
        <Row
          label="Orders to approve"
          control={
            <Switch
              value={ordersOn}
              onValueChange={alertsSupported
                ? (on) => handleToggleAlerts(on, setOrdersOn, setOrderAlertsEnabled) : undefined}
              disabled={!alertsSupported}
              trackColor={{ true: colors.accent }}
              accessibilityLabel="Orders to approve"
            />
          }
        />
      </Card>
      <Text style={styles.helpNote}>
        {!alertsSupported
          ? 'Not available in this build.'
          : alertsDenied
            ? 'Notifications are blocked in iOS Settings for Tusk Ledger.'
            : 'Bills due tomorrow, budgets past 80% or 100%, spending above your usual pace, unusually large charges, possible price hikes, and the Sunday week-in-review. Orders the trading bot is waiting on. Decided on this phone after each sync. With the app closed, iOS chooses when to sync, so an alert can come late or not at all. Nothing is sent to a server.'}
      </Text>

      {/* ── Ask Tusk review log ─────────────────────────────────── */}
      <SectionHeader label="Ask Tusk" />
      <Card padded={false}>
        <Row label="Flagged answers sent" value={String(flagsSent)} first />
        <Row label="Waiting to send" value={String(flagsPending)} />
        {flagsPending > 0 && <Row label="Send now" onPress={() => { flushFlags().catch(() => {}); }} link />}
      </Card>
      <Text style={styles.helpNote}>
        Thumbs-down any answer in Ask that's off. Flags queue here while offline and go to the laptop's
        review log on the next sync — the same log the web app's thumbs use.
      </Text>

      {/* ── Read-only — the contract this app is built on ───────── */}
      <SectionHeader label="Read-only" />
      <Card style={styles.readonlyCard}>
        <View style={styles.readonlyHeader}>
          <Text style={styles.readonlyIcon}>👁️</Text>
          <View style={{ flex: 1 }}>
            <Text style={type.h2}>This phone only reads your data</Text>
            <Text style={[type.small, { marginTop: 2, color: colors.accent }]}>
              On · by design
            </Text>
          </View>
        </View>
        <Text style={[type.small, { marginTop: space(3) }]}>
          Edits, categorization, budgets — all that lives on the laptop. The
          phone is a fast read of the same data. The one exception is
          approving the trading bot's orders, which you turn on yourself from
          the laptop and confirm with Face ID each time.
        </Text>
      </Card>

      {/* ── About ───────────────────────────────────────────────── */}
      <SectionHeader label="About" />
      <Card padded={false}>
        <Row label="Version" value={appJson.expo.version} first />
      </Card>
    </Screen>
  );
}

/**
 * App lock, hidden amounts and haptics. All three are settings of this
 * phone only. The lock switch goes through changeLock(), which asks for
 * Face ID / passcode first and refuses when the phone couldn't unlock again.
 */
function PrivacySection() {
  const { colors } = useTheme();
  const styles = useStyles();
  const lockEnabled = usePrivacyStore((s) => s.lockEnabled);
  const graceMs = usePrivacyStore((s) => s.graceMs);
  const hideAmounts = usePrivacyStore((s) => s.hideAmounts);
  const hapticsEnabled = usePrivacyStore((s) => s.hapticsEnabled);
  const setGraceMs = usePrivacyStore((s) => s.setGraceMs);
  const setHideAmounts = usePrivacyStore((s) => s.setHideAmounts);
  const setHapticsEnabled = usePrivacyStore((s) => s.setHapticsEnabled);
  const [lockPending, setLockPending] = useState(false);
  const [lockMessage, setLockMessage] = useState<string | null>(null);

  // Say up front why the lock can't be turned on. The switch stays live, so
  // it works as soon as Face ID has been set up in iPhone Settings.
  useEffect(() => {
    let cancelled = false;
    if (!usePrivacyStore.getState().lockEnabled) {
      lockUnavailableReason().then((reason) => {
        if (!cancelled && reason) setLockMessage(reason);
      });
    }
    return () => {
      cancelled = true;
    };
  }, []);

  async function handleToggleLock(next: boolean) {
    setLockPending(true);
    const r = await changeLock(next);
    setLockPending(false);
    setLockMessage(r.message ?? null);
  }

  async function reportUnsaved(saved: Promise<boolean>) {
    if (!(await saved)) {
      Alert.alert('Setting not saved', 'It applies until you close Tusk Ledger. Try again to keep it.');
    }
  }

  return (
    <>
      {/* ── Privacy ─────────────────────────────────────────────── */}
      <SectionHeader label="Privacy" />
      <Card padded={false}>
        <Row
          label="App lock"
          first
          control={
            <Switch
              value={lockEnabled}
              onValueChange={handleToggleLock}
              disabled={lockPending}
              trackColor={{ true: colors.accent }}
              accessibilityLabel="App lock"
            />
          }
        />
      </Card>
      <Text style={styles.helpNote}>
        Require Face ID or your passcode to open Tusk Ledger.
      </Text>
      {lockMessage ? (
        <Text style={styles.warnNote} accessibilityLiveRegion="polite">{lockMessage}</Text>
      ) : null}

      {lockEnabled ? (
        <>
          <Card padded={false} style={styles.nextCard}>
            <Row label="Require unlock" first />
            <View accessibilityRole="radiogroup" accessibilityLabel="Require unlock">
              {GRACE_OPTIONS.map((o) => {
                const selected = graceMs === o.ms;
                return (
                  <Pressable
                    key={o.ms}
                    onPress={() => {
                      haptic.selection();
                      reportUnsaved(setGraceMs(o.ms));
                    }}
                    accessibilityRole="radio"
                    accessibilityLabel={o.label}
                    accessibilityState={{ checked: selected }}
                    style={({ pressed }) => [styles.row, styles.rowDivider, pressed && { opacity: 0.6 }]}>
                    <Text style={[styles.optionText, selected && styles.optionTextSelected]}>
                      {o.label}
                    </Text>
                    {selected ? <Text style={styles.check}>✓</Text> : null}
                  </Pressable>
                );
              })}
            </View>
          </Card>
          <Text style={styles.helpNote}>
            How long you can be away before it locks. Closing the app always locks it.
          </Text>
        </>
      ) : null}

      <Card padded={false} style={styles.nextCard}>
        <Row
          label="Hide amounts"
          first
          control={
            <Switch
              value={hideAmounts}
              onValueChange={(on) => {
                reportUnsaved(setHideAmounts(on));
                // The widget keeps the last snapshot until it gets another.
                publishSnapshot();
              }}
              trackColor={{ true: colors.accent }}
              accessibilityLabel="Hide amounts"
            />
          }
        />
      </Card>
      <Text style={styles.helpNote}>
        Show •••• instead of dollar figures and percentages. New alerts leave them out too.
      </Text>

      <Card padded={false} style={styles.nextCard}>
        <Row
          label="Haptics"
          first
          control={
            <Switch
              value={hapticsEnabled}
              onValueChange={(on) => reportUnsaved(setHapticsEnabled(on))}
              trackColor={{ true: colors.accent }}
              accessibilityLabel="Haptics"
            />
          }
        />
      </Card>
      <Text style={styles.helpNote}>Subtle taps as you use the app.</Text>
    </>
  );
}

function prettyStatus(s: string): string {
  switch (s) {
    case 'idle': return 'Up to date';
    case 'syncing': return 'Syncing now…';
    case 'offline': return 'Offline (laptop unreachable)';
    case 'error': return 'Error — see message below';
    case 'unauthed': return 'Token revoked — re-pair';
    case 'unpaired': return 'Not paired';
    default: return s;
  }
}

function statusColor(s: string, colors: Palette): string {
  switch (s) {
    case 'idle': return colors.income;
    case 'syncing': return colors.accent;
    case 'offline': return colors.textMuted;
    case 'error': return colors.expense;
    default: return colors.warning;
  }
}

/**
 * iOS-grouped settings row. Three flavors:
 *   - value row: label left, muted value right (optional status dot)
 *   - action row: tappable label (link blue or destructive red)
 *   - control row: label left, an inline control (Switch) right
 */
function Row({
  label,
  value,
  dot,
  control,
  onPress,
  danger,
  link,
  first,
}: {
  label: string;
  value?: string;
  dot?: string;
  control?: ReactNode;
  onPress?: () => void;
  danger?: boolean;
  link?: boolean;
  first?: boolean;
}) {
  const { colors, type } = useTheme();
  const styles = useStyles();
  const isAction = !!onPress;
  const labelColor = danger ? colors.expense : link ? colors.link : colors.text;
  const inner = (
    <>
      <Text
        style={[type.body, { color: labelColor, flexShrink: 1 }]}
        numberOfLines={1}>
        {label}
      </Text>
      <View style={styles.rowRight}>
        {dot ? <View style={[styles.statusDot, { backgroundColor: dot }]} /> : null}
        {value != null ? (
          <Text style={styles.rowValue} numberOfLines={1}>
            {value}
          </Text>
        ) : null}
        {control ?? null}
        {isAction && !danger && !link ? (
          <Text style={styles.chevron}>›</Text>
        ) : null}
      </View>
    </>
  );

  if (isAction) {
    return (
      <Pressable
        onPress={onPress}
        accessibilityRole="button"
        accessibilityLabel={label}
        style={({ pressed }) => [
          styles.row,
          !first && styles.rowDivider,
          pressed && { opacity: 0.6 },
        ]}>
        {inner}
      </Pressable>
    );
  }
  return (
    <View style={[styles.row, !first && styles.rowDivider]}>{inner}</View>
  );
}

const useStyles = makeStyles(({ colors, type }) => ({
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    minHeight: layout.minTouch + 4,
    paddingHorizontal: layout.cardPad,
    paddingVertical: space(2.5),
    gap: space(3),
  },
  rowDivider: {
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.border,
  },
  rowRight: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space(2),
    flexShrink: 1,
    minWidth: 0,
  },
  rowValue: {
    fontSize: 15,
    color: colors.textMuted,
    fontVariant: ['tabular-nums'],
    textAlign: 'right',
    flexShrink: 1,
  },
  segments: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    flexShrink: 1,
    borderRadius: radius.sm,
    padding: 2,
    backgroundColor: colors.surfaceElevated,
  },
  segment: {
    minHeight: 30,
    justifyContent: 'center',
    paddingHorizontal: space(3),
    borderRadius: radius.sm - 2,
    borderWidth: 1,
    borderColor: 'transparent',
  },
  segmentSelected: {
    backgroundColor: colors.surface,
    borderColor: colors.accent,
  },
  segmentText: {
    fontSize: 13,
    fontWeight: '600',
    color: colors.textMuted,
  },
  segmentTextSelected: { color: colors.accent },
  statusDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
  },
  chevron: {
    fontSize: 18,
    color: colors.textFaint,
  },
  errorText: {
    color: colors.expense,
    fontSize: 13,
    lineHeight: 18,
    paddingHorizontal: layout.cardPad,
    paddingBottom: space(2.5),
  },
  demoNote: {
    ...type.small,
    color: colors.warning,
    marginTop: space(2),
    paddingHorizontal: space(1),
  },
  warnNote: {
    ...type.small,
    color: colors.warning,
    marginTop: space(1),
    paddingHorizontal: space(1),
  },
  nextCard: { marginTop: space(4) },
  optionText: { ...type.body, color: colors.textMuted, flexShrink: 1 },
  optionTextSelected: { color: colors.text, fontWeight: '600' },
  check: { fontSize: 16, fontWeight: '700', color: colors.accent },
  helpNote: {
    ...type.small,
    color: colors.textFaint,
    marginTop: space(2),
    paddingHorizontal: space(1),
  },
  readonlyCard: {
    borderColor: colors.accentBg,
    backgroundColor: colors.surface,
  },
  readonlyHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space(3),
  },
  readonlyIcon: {
    fontSize: 22,
  },
}));
