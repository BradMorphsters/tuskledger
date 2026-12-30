/** Full-screen camera for the approval code on the laptop's Agent Trading page. */
import { CameraView, useCameraPermissions } from 'expo-camera';
import { useRef, useState } from 'react';
import { ActivityIndicator, Modal, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import TextButton, { PrimaryButton } from '../spending/TextButton';
import { darkColors, radius, space } from '../theme';
import { turnOnApprovals } from './api';

interface Props {
  visible: boolean;
  onClose(): void;
  onDone(): void;
}

export default function ScanCode({ visible, onClose, onDone }: Props) {
  return (
    <Modal visible={visible} animationType="slide" onRequestClose={onClose}>
      {visible ? <Scanner onClose={onClose} onDone={onDone} /> : null}
    </Modal>
  );
}

function Scanner({ onClose, onDone }: Omit<Props, 'visible'>) {
  const insets = useSafeAreaInsets();
  const [permission, ask] = useCameraPermissions();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // A ref, because the camera reports the same code many times a second.
  const taken = useRef(false);

  async function onScan(text: string) {
    if (taken.current) return;
    taken.current = true;
    setBusy(true);
    try {
      await turnOnApprovals(text);
      onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  const granted = permission?.granted === true;
  return (
    <View style={styles.page}>
      {granted && !error ? (
        <CameraView
          style={StyleSheet.absoluteFill}
          barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
          onBarcodeScanned={busy ? undefined : (e) => onScan(e.data)}
        />
      ) : null}
      <View style={[styles.panel, { paddingBottom: Math.max(insets.bottom, space(5)) }]}>
        <Text style={styles.title}>{error ? "That didn't work" : 'Scan the code on your laptop'}</Text>
        <Text style={styles.body}>
          {error ?? (granted
            ? 'Tusk Ledger → Agent Trading → Approve from your phone.'
            : 'Tusk Ledger needs the camera to read the code.')}
        </Text>
        {busy ? <ActivityIndicator color="#fff" /> : null}
        {!granted && permission ? (
          permission.canAskAgain
            ? <PrimaryButton label="Allow camera" onPress={ask} />
            : <Text style={styles.body}>Turn it on in iPhone Settings, under Tusk Ledger.</Text>
        ) : null}
        {error ? (
          <PrimaryButton
            label="Try again"
            onPress={() => {
              taken.current = false;
              setError(null);
            }}
          />
        ) : null}
        <View style={styles.cancel}>
          <TextButton label="Cancel" onPress={onClose} />
        </View>
      </View>
    </View>
  );
}

// Dark in both schemes, like the pairing camera.
const styles = StyleSheet.create({
  page: { flex: 1, backgroundColor: '#000', justifyContent: 'flex-end' },
  panel: {
    gap: space(3),
    padding: space(5),
    backgroundColor: darkColors.surface,
    borderTopLeftRadius: radius.xl,
    borderTopRightRadius: radius.xl,
  },
  title: { color: '#fff', fontSize: 18, fontWeight: '700' },
  body: { color: 'rgba(255,255,255,0.8)', fontSize: 15, lineHeight: 21 },
  cancel: { alignItems: 'center', paddingVertical: space(2) },
});
