/**
 * The microphone beside Ask's text box: tap, speak, tap again. The words land
 * in the box for the owner to check and send; a misheard question is never
 * asked by itself. Hidden unless the laptop says it can transcribe.
 *
 * Leaving the screen, locking or switching apps throws the recording away.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Alert, AppState, Pressable, View } from 'react-native';
import { haptic } from '../haptics';
import { fetchVoiceStatus, NetworkError, transcribe } from '../sync/api';
import { laptopAnswers } from '../sync/connect';
import { useSyncStore } from '../sync/manager';
import { layout, makeStyles, useTheme } from '../theme';
import { setDraft, useChatStore } from './chatStore';
import { canRecord, cancelRecording, deleteRecording, MicrophoneDenied, startRecording, stopRecording } from './voice';

/** The laptop refuses much longer ones. */
const MAX_MS = 60_000;

const NEEDS_LAPTOP = 'It turns speech into text, so this needs your home Wi-Fi or Tailscale. You can still type.';

type Phase = 'idle' | 'starting' | 'recording' | 'transcribing';

export default function MicButton({ disabled }: { disabled: boolean }) {
  const { colors } = useTheme();
  const styles = useStyles();
  const lastSyncedAt = useSyncStore((s) => s.lastSyncedAt);
  const [offered, setOffered] = useState(false);
  const [phase, setPhaseState] = useState<Phase>('idle');
  // Also a ref: timers and AppState events must see the latest.
  const now = useRef<Phase>('idle');
  const limit = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const setPhase = useCallback((p: Phase) => {
    now.current = p;
    setPhaseState(p);
  }, []);

  // Asked again after each sync until yes: the laptop may have been away.
  useEffect(() => {
    if (offered || !canRecord()) return;
    let cancelled = false;
    fetchVoiceStatus().then((ok) => !cancelled && setOffered(ok), () => {});
    return () => {
      cancelled = true;
    };
  }, [offered, lastSyncedAt]);

  const discard = useCallback(() => {
    clearTimeout(limit.current);
    if (now.current !== 'starting' && now.current !== 'recording') return;
    now.current = 'idle';
    cancelRecording();
  }, []);

  useEffect(() => {
    const sub = AppState.addEventListener('change', (s) => {
      // Not `inactive`: the permission question causes that one.
      if (s !== 'background') return;
      const was = now.current;
      discard();
      if (was !== now.current) setPhase('idle');
    });
    return () => {
      sub.remove();
      discard();
    };
  }, [discard, setPhase]);

  const stop = useCallback(async () => {
    if (now.current !== 'recording') return;
    clearTimeout(limit.current);
    setPhase('transcribing');
    haptic.light();
    const { epoch } = useChatStore.getState();
    let uri: string | null = null;
    try {
      uri = await stopRecording();
      const text = uri ? await transcribe(uri) : '';
      // Unpaired or switched to demo meanwhile: that chat is gone.
      if (useChatStore.getState().epoch !== epoch) return;
      if (text) {
        const { draft } = useChatStore.getState();
        setDraft((draft.trim() ? `${draft.trim()} ${text}` : text).slice(0, 600));
      } else {
        Alert.alert("Didn't catch that", 'Try again a little closer to the phone.');
      }
    } catch (e) {
      if (e instanceof NetworkError) {
        Alert.alert("Couldn't reach your laptop", NEEDS_LAPTOP);
      } else {
        Alert.alert("Couldn't make that out", 'Your laptop had trouble with the recording. Try again, or type it.');
      }
    } finally {
      deleteRecording(uri);
      setPhase('idle');
    }
  }, [setPhase]);

  const start = useCallback(async () => {
    if (now.current !== 'idle') return;
    setPhase('starting');
    // Before they speak, not after. An online start isn't held up by this.
    if (useSyncStore.getState().status === 'offline' && !(await laptopAnswers())) {
      if ((now.current as Phase) !== 'starting') return;
      setPhase('idle');
      Alert.alert("Can't reach your laptop", NEEDS_LAPTOP);
      return;
    }
    if ((now.current as Phase) !== 'starting') return;
    try {
      await startRecording();
      // Discarded (another app, the lock) while it was starting.
      if ((now.current as Phase) !== 'starting') {
        await cancelRecording();
        return;
      }
      setPhase('recording');
      haptic.light();
      limit.current = setTimeout(stop, MAX_MS);
    } catch (e) {
      if ((now.current as Phase) !== 'starting') return;
      setPhase('idle');
      Alert.alert(
        e instanceof MicrophoneDenied ? 'Microphone is off' : "Couldn't start recording",
        e instanceof MicrophoneDenied
          ? 'Allow the microphone for Tusk Ledger in iPhone Settings to speak a question.'
          : 'Another app may be using the microphone. Try again.',
      );
    }
  }, [setPhase, stop]);

  if (!offered) return null;
  const recording = phase === 'recording';
  const waiting = phase === 'starting' || phase === 'transcribing';
  const color = recording ? colors.onAccent : colors.text;
  return (
    <Pressable
      onPress={recording ? stop : start}
      disabled={waiting || (disabled && !recording)}
      style={({ pressed }) => [
        styles.button,
        recording && styles.recording,
        disabled && !recording && { opacity: 0.4 },
        pressed && { opacity: 0.7 },
      ]}
      accessibilityRole="button"
      accessibilityState={{ busy: waiting, disabled: waiting || (disabled && !recording) }}
      accessibilityLabel={recording ? 'Stop recording' : 'Speak a question'}>
      {waiting ? (
        <ActivityIndicator size="small" color={colors.textMuted} />
      ) : recording ? (
        <View style={[styles.square, { backgroundColor: color }]} />
      ) : (
        <View style={styles.mic}>
          <View style={[styles.capsule, { backgroundColor: color }]} />
          <View style={[styles.cradle, { borderColor: color }]} />
          <View style={[styles.stem, { backgroundColor: color }]} />
        </View>
      )}
    </Pressable>
  );
}

const useStyles = makeStyles(({ colors }) => ({
  button: {
    width: layout.minTouch,
    height: layout.minTouch,
    borderRadius: layout.minTouch / 2,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surface,
    alignItems: 'center',
    justifyContent: 'center',
  },
  recording: { backgroundColor: colors.expense, borderColor: colors.expense },
  square: { width: 14, height: 14, borderRadius: 3 },
  mic: { width: 18, height: 22, alignItems: 'center' },
  capsule: { width: 8, height: 13, borderRadius: 4 },
  cradle: {
    position: 'absolute',
    top: 6,
    width: 16,
    height: 11,
    borderWidth: 2,
    borderTopWidth: 0,
    borderBottomLeftRadius: 8,
    borderBottomRightRadius: 8,
  },
  stem: { position: 'absolute', top: 17, width: 2, height: 5 },
}));
