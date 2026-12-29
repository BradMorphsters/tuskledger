/**
 * Home's own scroll view, used with <Screen scroll={false}>. Same padding
 * and pull-to-refresh as the shared one, plus what the "Can I afford…"
 * field at the very bottom needs: the content moves clear of the keyboard,
 * and dragging puts the keyboard away. Tapping the Home tab again scrolls
 * to the top.
 */
import { useScrollToTop } from '@react-navigation/native';
import { ReactNode, useRef } from 'react';
import { RefreshControl, ScrollView, type ScrollViewInstance } from 'react-native';
import { useSyncStore } from '../sync/manager';
import { refreshWithHaptic } from '../sync/refresh';
import { layout, space, useTheme } from '../theme';

const content = {
  paddingHorizontal: layout.screenPad,
  paddingTop: space(2),
  paddingBottom: space(8),
};

export default function HomeScroll({ children }: { children: ReactNode }) {
  const { colors } = useTheme();
  const syncing = useSyncStore((s) => s.status === 'syncing');
  const ref = useRef<ScrollViewInstance>(null);
  useScrollToTop(ref);
  return (
    <ScrollView
      ref={ref}
      contentContainerStyle={content}
      automaticallyAdjustKeyboardInsets
      keyboardDismissMode="on-drag"
      keyboardShouldPersistTaps="handled"
      refreshControl={
        <RefreshControl refreshing={syncing} onRefresh={refreshWithHaptic} tintColor={colors.textMuted} />
      }>
      {children}
    </ScrollView>
  );
}
