/**
 * Recording a spoken question. The laptop turns it into text
 * (POST /api/mobile/voice/transcribe); nothing is recognised by Apple or by
 * any server, and the file is deleted as soon as it has been used.
 *
 * One recording at a time. Every start ends in exactly one stop() or
 * cancel(). See haptics.ts for why the native module is probed first.
 */
import { requireOptionalNativeModule } from 'expo';

type Audio = typeof import('expo-audio');
type Recorder = InstanceType<Audio['AudioModule']['AudioRecorder']>;

/** What the laptop's model expects: 16 kHz, mono, 16-bit WAV. */
const FORMAT = {
  extension: '.wav',
  sampleRate: 16000,
  numberOfChannels: 1,
  bitRate: 256000,
  outputFormat: 'lpcm',
  audioQuality: 96,
  linearPCMBitDepth: 16,
  linearPCMIsBigEndian: false,
  linearPCMIsFloat: false,
};

let current: { audio: Audio; recorder: Recorder } | null = null;

export const canRecord = (): boolean => !!requireOptionalNativeModule('ExpoAudio');

export class MicrophoneDenied extends Error {}

export async function startRecording(): Promise<void> {
  if (current || !canRecord()) throw new Error('Recording is not available.');
  const audio = require('expo-audio') as Audio;
  if (!(await audio.requestRecordingPermissionsAsync()).granted) throw new MicrophoneDenied();
  await audio.setAudioModeAsync({ allowsRecording: true, playsInSilentMode: true });
  // Takes the options already flattened for iOS, as useAudioRecorder does.
  const recorder = new audio.AudioModule.AudioRecorder(FORMAT as object);
  current = { audio, recorder };
  try {
    await recorder.prepareToRecordAsync();
    // Cancelled while iOS was getting ready.
    if (current?.recorder !== recorder) throw new Error('Cancelled.');
    recorder.record();
  } catch (e) {
    await cancelRecording();
    throw e;
  }
}

async function finish(): Promise<string | null> {
  const ended = current;
  current = null;
  if (!ended) return null;
  try {
    await ended.recorder.stop();
    return ended.recorder.uri;
  } catch {
    return null;
  } finally {
    ended.recorder.release();
    // Gives other apps' sound back its normal route.
    await ended.audio.setAudioModeAsync({ allowsRecording: false }).catch(() => {});
  }
}

/** Ends the recording. The file's address, or null if there is none. */
export const stopRecording = finish;

export async function cancelRecording(): Promise<void> {
  deleteRecording(await finish());
}

export function deleteRecording(uri: string | null): void {
  if (!uri) return;
  try {
    const { File } = require('expo-file-system') as typeof import('expo-file-system');
    new File(uri).delete();
  } catch {
    // It is in the cache folder, which iOS clears in its own time.
  }
}
