/**
 * Opaque branded screen shared by the lock and the app-switcher shield.
 * Same mark as PairingScreen's BrandMark. Both users keep it in the same
 * spot, so the shield coming and going over the lock isn't noticeable.
 */
import type { ReactNode } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { makeStyles, space } from '../theme';

export default function BrandCover({ footer }: { footer?: ReactNode }) {
  const styles = useStyles();
  return (
    <View style={styles.fill}>
      <View style={styles.badge}>
        <Text style={styles.emoji} accessible={false} allowFontScaling={false}>🐘</Text>
      </View>
      <Text style={styles.wordmark} accessibilityRole="header">
        Tusk <Text style={styles.gold}>Ledger</Text>
      </Text>
      {/* Absolute, so its height never moves the mark. */}
      {footer ? <View style={styles.footer}>{footer}</View> : null}
    </View>
  );
}

const useStyles = makeStyles((t) => ({
  fill: {
    ...StyleSheet.absoluteFillObject,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: t.colors.bg,
  },
  badge: {
    width: 72,
    height: 72,
    borderRadius: 22,
    backgroundColor: t.colors.accentBg,
    borderWidth: 1,
    borderColor: t.colors.accent,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: space(3),
  },
  emoji: { fontSize: 34 },
  wordmark: { fontSize: 26, fontWeight: '800', letterSpacing: -0.4, color: t.colors.text },
  gold: { color: t.colors.accent },
  footer: {
    position: 'absolute',
    left: space(6),
    right: space(6),
    bottom: space(16),
    alignItems: 'center',
  },
}));
