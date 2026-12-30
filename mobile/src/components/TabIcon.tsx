/**
 * TabIcon — minimalist geometric tab-bar icons drawn with plain Views.
 *
 * Why not an icon font: @expo/vector-icons isn't physically installed
 * in this project and the brief is zero new dependencies. A few tiny
 * compositions of rounded rectangles read crisply at tab-bar size and
 * tint cleanly with the navigator's active/inactive colors:
 *
 *   home      house: a turned square for the roof over a body with a door
 *   spending  payment card with its stripe and chip punched out
 *   wealth    three ascending chart columns
 *   trading   two arrows, up and down
 *   ask       speech bubble with a small tail
 *   settings  gear: a ring with eight teeth (Screen header)
 *   back      chevron (Screen header)
 */
import { StyleSheet, View } from 'react-native';
import { extraColors, useTheme } from '../theme';

export type TabIconName =
  | 'home'
  | 'spending'
  | 'wealth'
  | 'trading'
  | 'ask'
  | 'settings'
  | 'back';

interface Props {
  name: TabIconName;
  color: string;
  size?: number;
}

export default function TabIcon({ name, color, size = 24 }: Props) {
  const { scheme } = useTheme();
  const s = size;
  switch (name) {
    case 'home': {
      return (
        <View style={[styles.box, { width: s, height: s }]}>
          <View
            style={{
              position: 'absolute',
              top: s * 0.14,
              width: s * 0.62,
              height: s * 0.62,
              borderRadius: s * 0.1,
              backgroundColor: color,
              transform: [{ rotate: '45deg' }],
            }}
          />
          {/* Covers the roof square's lower corner. */}
          <View
            style={{
              position: 'absolute',
              top: s * 0.45,
              width: s * 0.68,
              height: s * 0.5,
              borderBottomLeftRadius: s * 0.12,
              borderBottomRightRadius: s * 0.12,
              backgroundColor: color,
              alignItems: 'center',
              justifyContent: 'flex-end',
            }}>
            <View
              style={{
                width: s * 0.2,
                height: s * 0.28,
                borderTopLeftRadius: s * 0.06,
                borderTopRightRadius: s * 0.06,
                backgroundColor: extraColors[scheme].iconCutout,
              }}
            />
          </View>
        </View>
      );
    }
    case 'spending': {
      const cutout = extraColors[scheme].iconCutout;
      return (
        <View style={[styles.box, { width: s, height: s }]}>
          <View
            style={{
              width: s * 0.98,
              height: s * 0.7,
              borderRadius: s * 0.14,
              backgroundColor: color,
              overflow: 'hidden',
            }}>
            <View style={{ marginTop: s * 0.15, height: s * 0.13, backgroundColor: cutout }} />
            <View
              style={{
                marginTop: s * 0.14,
                marginLeft: s * 0.13,
                width: s * 0.24,
                height: s * 0.09,
                borderRadius: s * 0.045,
                backgroundColor: cutout,
              }}
            />
          </View>
        </View>
      );
    }
    case 'wealth': {
      const col = (h: number, o = 1) => (
        <View
          style={{
            width: s * 0.2,
            height: s * h,
            borderRadius: s * 0.08,
            backgroundColor: color,
            opacity: o,
          }}
        />
      );
      return (
        <View style={[styles.box, { width: s, height: s, flexDirection: 'row', alignItems: 'flex-end', justifyContent: 'center', gap: s * 0.12 }]}>
          {col(0.45, 0.5)}
          {col(0.7, 0.75)}
          {col(0.95)}
        </View>
      );
    }
    case 'trading': {
      const arrow = (up: boolean) => (
        <View style={{ height: s * 0.86, width: s * 0.36, alignItems: 'center', transform: [{ rotate: up ? '0deg' : '180deg' }] }}>
          <View
            style={{
              borderLeftWidth: s * 0.2,
              borderRightWidth: s * 0.2,
              borderBottomWidth: s * 0.3,
              borderLeftColor: 'transparent',
              borderRightColor: 'transparent',
              borderBottomColor: color,
            }}
          />
          <View
            style={{
              flex: 1,
              width: s * 0.15,
              backgroundColor: color,
              borderBottomLeftRadius: s * 0.07,
              borderBottomRightRadius: s * 0.07,
            }}
          />
        </View>
      );
      return (
        <View style={[styles.box, { width: s, height: s, flexDirection: 'row', gap: s * 0.12 }]}>
          {arrow(true)}
          {arrow(false)}
        </View>
      );
    }
    case 'ask': {
      // Rounded speech bubble + a tail; two dots so it reads as "chat".
      return (
        <View style={[styles.box, { width: s, height: s }]}>
          <View
            style={{
              width: s * 0.92,
              height: s * 0.68,
              borderRadius: s * 0.22,
              backgroundColor: color,
              flexDirection: 'row',
              alignItems: 'center',
              justifyContent: 'center',
              gap: s * 0.12,
              marginTop: -s * 0.08,
            }}>
            <View style={{ width: s * 0.12, height: s * 0.12, borderRadius: s * 0.06, backgroundColor: extraColors[scheme].iconCutout }} />
            <View style={{ width: s * 0.12, height: s * 0.12, borderRadius: s * 0.06, backgroundColor: extraColors[scheme].iconCutout }} />
            <View style={{ width: s * 0.12, height: s * 0.12, borderRadius: s * 0.06, backgroundColor: extraColors[scheme].iconCutout }} />
          </View>
          <View
            style={{
              width: s * 0.22,
              height: s * 0.22,
              backgroundColor: color,
              alignSelf: 'flex-start',
              marginLeft: s * 0.18,
              marginTop: -s * 0.1,
              transform: [{ rotate: '45deg' }],
              borderBottomLeftRadius: s * 0.04,
            }}
          />
        </View>
      );
    }
    case 'settings': {
      return (
        <View style={[styles.box, { width: s, height: s }]}>
          {[0, 45, 90, 135, 180, 225, 270, 315].map((deg) => (
            <View
              key={deg}
              style={{
                position: 'absolute',
                width: s * 0.2,
                height: s * 0.2,
                borderRadius: s * 0.05,
                backgroundColor: color,
                // Turn first, then move out along the turned axis.
                transform: [{ rotate: `${deg}deg` }, { translateY: -s * 0.38 }],
              }}
            />
          ))}
          <View
            style={{
              width: s * 0.72,
              height: s * 0.72,
              borderRadius: s * 0.36,
              borderWidth: s * 0.2,
              borderColor: color,
            }}
          />
        </View>
      );
    }
    case 'back': {
      return (
        <View style={[styles.box, { width: s, height: s }]}>
          <View
            style={{
              width: s * 0.5,
              height: s * 0.5,
              marginLeft: s * 0.22,
              borderLeftWidth: s * 0.11,
              borderBottomWidth: s * 0.11,
              borderColor: color,
              transform: [{ rotate: '45deg' }],
            }}
          />
        </View>
      );
    }
  }
}

const styles = StyleSheet.create({
  box: {
    alignItems: 'center',
    justifyContent: 'center',
  },
});
