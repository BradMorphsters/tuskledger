/**
 * Bottom sheet for short forms. Close it by dragging the header down, by
 * tapping outside, with the close button, or with VoiceOver's escape
 * gesture. It rises above the keyboard and its content scrolls.
 *
 * With Reduce Motion on, reanimated skips straight to the end positions.
 */
import { type ReactNode, useEffect, useState } from 'react';
import {
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from 'react-native';
import { Gesture, GestureDetector, GestureHandlerRootView } from 'react-native-gesture-handler';
import Animated, {
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  withTiming,
} from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { scheduleOnRN } from 'react-native-worklets';
import { darkColors, layout, makeStyles, maxDisplayFontScale, motion, radius, space, useTheme } from '../theme';

interface Props {
  visible: boolean;
  onClose(): void;
  title: string;
  /** Left side of the header, e.g. a Reset button. */
  headerLeft?: ReactNode;
  /** Stays below the scrolling content. */
  footer?: ReactNode;
  children: ReactNode;
}

/** Dragging this far, or this fast, closes the sheet. */
const CLOSE_DISTANCE = 110;
const CLOSE_VELOCITY = 900;

export default function BottomSheet({ visible, onClose, title, headerLeft, footer, children }: Props) {
  const { type } = useTheme();
  const styles = useStyles();
  const insets = useSafeAreaInsets();
  const { height } = useWindowDimensions();
  // Outlives `visible` by the closing animation.
  const [mounted, setMounted] = useState(visible);
  const y = useSharedValue(height);

  useEffect(() => {
    if (visible) {
      setMounted(true);
      y.value = withTiming(0, { duration: motion.base, easing: motion.easing.out });
    } else {
      y.value = withTiming(height, { duration: motion.base, easing: motion.easing.inOut }, (done) => {
        if (done) scheduleOnRN(setMounted, false);
      });
    }
  }, [visible, height, y]);

  const drag = Gesture.Pan()
    .onUpdate((e) => {
      y.value = Math.max(0, e.translationY);
    })
    .onEnd((e) => {
      if (e.translationY > CLOSE_DISTANCE || e.velocityY > CLOSE_VELOCITY) scheduleOnRN(onClose);
      else y.value = withSpring(0, motion.spring.snappy);
    });

  const sheetMotion = useAnimatedStyle(() => ({ transform: [{ translateY: y.value }] }));
  const scrimMotion = useAnimatedStyle(() => ({ opacity: 0.6 * Math.max(0, 1 - y.value / height) }));

  return (
    <Modal visible={mounted} transparent animationType="none" onRequestClose={onClose} statusBarTranslucent>
      {/* Gestures inside a Modal need their own root. */}
      <GestureHandlerRootView style={styles.fill}>
        <Animated.View style={[StyleSheet.absoluteFill, styles.scrim, scrimMotion]} />
        <KeyboardAvoidingView
          behavior={Platform.OS === 'ios' ? 'padding' : undefined}
          style={[styles.host, { paddingTop: insets.top + space(6) }]}>
          {/* Sighted shortcut only: VoiceOver has the close button. */}
          <Pressable style={StyleSheet.absoluteFill} onPress={onClose} accessible={false} />
          <Animated.View
            style={[styles.sheet, sheetMotion]}
            accessibilityViewIsModal
            onAccessibilityEscape={onClose}>
            <GestureDetector gesture={drag}>
              <View collapsable={false}>
                <View style={styles.grabber} />
                <View style={styles.header}>
                  <View style={styles.side}>{headerLeft}</View>
                  <Text
                    style={type.h2}
                    maxFontSizeMultiplier={maxDisplayFontScale}
                    accessibilityRole="header">
                    {title}
                  </Text>
                  <View style={[styles.side, styles.right]}>
                    <Pressable
                      onPress={onClose}
                      accessibilityRole="button"
                      accessibilityLabel="Close"
                      style={({ pressed }) => [styles.close, pressed && styles.pressed]}>
                      <Text style={styles.closeText} allowFontScaling={false}>✕</Text>
                    </Pressable>
                  </View>
                </View>
              </View>
            </GestureDetector>
            <ScrollView
              style={styles.scroll}
              contentContainerStyle={styles.content}
              keyboardShouldPersistTaps="handled"
              keyboardDismissMode="interactive">
              {children}
            </ScrollView>
            {footer ? (
              <View style={[styles.footer, { paddingBottom: Math.max(insets.bottom, space(4)) }]}>{footer}</View>
            ) : null}
          </Animated.View>
        </KeyboardAvoidingView>
      </GestureHandlerRootView>
    </Modal>
  );
}

const useStyles = makeStyles(({ colors }) => ({
  fill: { flex: 1 },
  // Dark in both schemes: a cream scrim over a cream page hides nothing.
  scrim: { backgroundColor: darkColors.bg },
  host: { flex: 1, justifyContent: 'flex-end' },
  sheet: {
    flexShrink: 1,
    backgroundColor: colors.bg,
    borderTopLeftRadius: radius.xl,
    borderTopRightRadius: radius.xl,
    overflow: 'hidden',
  },
  grabber: {
    alignSelf: 'center',
    width: 36,
    height: 5,
    borderRadius: 3,
    backgroundColor: colors.border,
    marginTop: space(2),
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: layout.minTouch + space(2),
    paddingHorizontal: layout.screenPad,
  },
  side: { flex: 1, alignItems: 'flex-start' },
  right: { alignItems: 'flex-end' },
  close: {
    width: layout.minTouch,
    height: layout.minTouch,
    marginRight: -space(3),
    alignItems: 'center',
    justifyContent: 'center',
  },
  closeText: { fontSize: 17, fontWeight: '600', color: colors.textMuted },
  pressed: { opacity: 0.5 },
  scroll: { flexGrow: 0, flexShrink: 1 },
  content: { paddingHorizontal: layout.screenPad, paddingBottom: space(6) },
  footer: {
    paddingHorizontal: layout.screenPad,
    paddingTop: space(3),
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.border,
  },
}));
