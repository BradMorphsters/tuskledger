/**
 * Opaque branded screen shared by the lock and the app-switcher shield.
 * It uses the app icon's artwork and colours whatever the theme. Both users
 * keep the mark in the same spot, so the shield coming and going over the
 * lock isn't noticeable. It is dead centre, where the launch screen has it.
 */
import type { ReactNode } from 'react';
import { StatusBar } from 'expo-status-bar';
import { StyleSheet, Text, View } from 'react-native';
import BrandLogo, { LOGO_SIZE } from '../components/BrandLogo';
import { brandColors, space } from '../theme';

export default function BrandCover({ footer }: { footer?: ReactNode }) {
  return (
    <View style={styles.fill}>
      <StatusBar style="light" />
      <BrandLogo />
      {/* Both absolute, so neither moves the mark. */}
      <Text style={styles.wordmark} accessibilityRole="header" allowFontScaling={false}>
        Tusk <Text style={styles.mint}>Ledger</Text>
      </Text>
      {footer ? <View style={styles.footer}>{footer}</View> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  fill: {
    ...StyleSheet.absoluteFill,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: brandColors.bg,
  },
  wordmark: {
    position: 'absolute',
    top: '50%',
    marginTop: LOGO_SIZE / 2 + space(5),
    fontSize: 30,
    lineHeight: 36,
    fontWeight: '800',
    letterSpacing: -0.5,
    color: brandColors.ivory,
  },
  mint: { color: brandColors.mint },
  footer: {
    position: 'absolute',
    left: space(6),
    right: space(6),
    bottom: space(16),
    alignItems: 'center',
  },
});
