/**
 * Screen — shared chrome for every screen inside the navigator: safe
 * area, header, StaleBanner, and (by default) a padded ScrollView whose
 * pull-to-refresh runs a sync.
 *
 * The header picks its form by itself. The first screen of a stack gets
 * a large left-aligned title; a pushed screen gets a back chevron and a
 * compact centred title. Navigators draw no header of their own.
 *
 * `scroll={false}` for screens that own their scrolling (the
 * Transactions SectionList) — the header and banner still render, the
 * children fill the rest.
 */
import { ReactNode } from 'react';
import { useNavigation, useNavigationState, useRoute } from '@react-navigation/native';
import {
  RefreshControl,
  ScrollView,
  Text,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useSyncStore } from '../sync/manager';
import { refreshWithHaptic } from '../sync/refresh';
import { layout, makeStyles, maxDisplayFontScale, space, useTheme } from '../theme';
import HeaderButton from './HeaderButton';
import StaleBanner from './StaleBanner';
import SyncBadge from './SyncBadge';

interface Props {
  title: string;
  /** Tiny uppercase line above a large title. Not drawn on pushed screens. */
  kicker?: string;
  /** Defaults to the SyncBadge; pass null to hide. */
  headerRight?: ReactNode;
  /** Buttons to the right of the SyncBadge; use HeaderButton. */
  actions?: ReactNode;
  /**
   * Replaces what the back chevron does. Pushed screens go back without
   * it; on the first screen of a stack it adds the chevron.
   */
  onBack?: () => void;
  /** Show the stale-data banner (default true). */
  banner?: boolean;
  scroll?: boolean;
  children: ReactNode;
}

/** Below the safe area, for a header without a kicker. */
export const SCREEN_HEADER_HEIGHT = layout.minTouch + space(3);

export default function Screen({
  title,
  kicker,
  headerRight,
  actions,
  onBack,
  banner = true,
  scroll = true,
  children,
}: Props) {
  const { colors, type } = useTheme();
  const styles = useStyles();
  const status = useSyncStore((s) => s.status);
  const insets = useSafeAreaInsets();
  const navigation = useNavigation();
  const route = useRoute();
  // Not canGoBack(): that is also true on a tab's first screen, where
  // "back" would mean the previous tab.
  const isRoot = useNavigationState((s) => s.routes[0]?.key === route.key);

  const goBack = () => {
    // A second tap during the pop would otherwise switch tabs.
    if (navigation.isFocused()) navigation.goBack();
  };
  const back = onBack ?? (isRoot ? undefined : goBack);

  const right = (
    <>
      {headerRight === undefined ? <SyncBadge /> : headerRight}
      {actions ? <View style={styles.actions}>{actions}</View> : null}
    </>
  );

  // Padding from the hook, not SafeAreaView: the native view applies its
  // inset a frame late, which shows as a jump while a card slides in.
  return (
    <View
      style={[
        styles.safe,
        { paddingTop: insets.top, paddingLeft: insets.left, paddingRight: insets.right },
      ]}>
      {back ? (
        <View style={styles.header}>
          {/* Equal sides keep the title centred. */}
          <View style={[styles.side, actions ? styles.sideWide : null]}>
            <View style={styles.back}>
              <HeaderButton icon="back" label="Back" onPress={back} />
            </View>
          </View>
          <Text
            style={[type.h2, styles.compactTitle]}
            numberOfLines={1}
            maxFontSizeMultiplier={maxDisplayFontScale}
            accessibilityRole="header">
            {title}
          </Text>
          <View style={[styles.side, styles.sideRight, actions ? styles.sideWide : null]}>
            {right}
          </View>
        </View>
      ) : (
        <View style={styles.header}>
          <View style={styles.headerLeft}>
            {kicker ? <Text style={[type.caption, styles.kicker]}>{kicker}</Text> : null}
            <Text
              style={type.display}
              numberOfLines={1}
              maxFontSizeMultiplier={maxDisplayFontScale}
              accessibilityRole="header">
              {title}
            </Text>
          </View>
          <View style={styles.sideRight}>{right}</View>
        </View>
      )}
      {banner ? <StaleBanner /> : null}
      {scroll ? (
        <ScrollView
          contentContainerStyle={styles.content}
          refreshControl={
            <RefreshControl
              refreshing={status === 'syncing'}
              onRefresh={refreshWithHaptic}
              tintColor={colors.textMuted}
            />
          }>
          {children}
          <View style={{ height: space(8) }} />
        </ScrollView>
      ) : (
        <View style={styles.fill}>{children}</View>
      )}
    </View>
  );
}

const useStyles = makeStyles(({ colors }) => ({
  safe: {
    flex: 1,
    backgroundColor: colors.bg,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    minHeight: SCREEN_HEADER_HEIGHT,
    paddingHorizontal: layout.screenPad,
    paddingTop: space(2),
    paddingBottom: space(1),
  },
  side: { flexGrow: 1, flexShrink: 0, flexBasis: 0, minWidth: 80 },
  sideWide: { minWidth: 80 + layout.minTouch },
  sideRight: { flexDirection: 'row', alignItems: 'center', justifyContent: 'flex-end' },
  // The glyph is narrower than its 44pt target; line it up with the
  // screen padding instead of the target's edge.
  back: { alignSelf: 'flex-start', marginLeft: -space(4) },
  actions: { flexDirection: 'row', marginLeft: space(1), marginRight: -space(2.5) },
  compactTitle: { flexShrink: 1, textAlign: 'center', paddingHorizontal: space(2) },
  headerLeft: {
    flexShrink: 1,
    minWidth: 0,
    paddingRight: space(3),
  },
  kicker: {
    color: colors.accent,
    marginBottom: 2,
  },
  content: {
    paddingHorizontal: layout.screenPad,
    paddingTop: space(2),
  },
  fill: { flex: 1 },
}));
