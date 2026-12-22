/**
 * What Home shows for the moment before the first read completes: the
 * hero, one attention row and the month card, at their final sizes.
 */
import { StyleSheet, View } from 'react-native';
import Card from '../components/Card';
import SectionHeader from '../components/SectionHeader';
import SkeletonBlock from '../components/SkeletonBlock';
import { layout, space } from '../theme';
import { HERO_CHART_HEIGHT } from './NetWorthHero';

/** A block centred in the line height of the text it stands for. */
function Line({ line, height, width }: { line: number; height: number; width: number }) {
  return (
    <View style={{ height: line, justifyContent: 'center' }}>
      <SkeletonBlock width={width} height={height} />
    </View>
  );
}

export default function HomeSkeleton() {
  return (
    <View accessible accessibilityLabel="Loading">
      <View style={styles.hero}>
        <Line line={22} height={10} width={84} />
        <Line line={41} height={32} width={220} />
        <View style={styles.chip}>
          <SkeletonBlock width={130} height={24} radius={12} />
        </View>
        <SkeletonBlock height={HERO_CHART_HEIGHT} style={styles.chart} />
        <View style={styles.ranges}>
          {[0, 1, 2].map((i) => (
            <SkeletonBlock key={i} width={46} height={30} radius={15} />
          ))}
        </View>
      </View>

      <SectionHeader label="Needs attention" />
      <Card padded={false}>
        <View style={styles.row}>
          <SkeletonBlock width={28} height={28} radius={14} />
          <View style={styles.rowText}>
            <Line line={21} height={14} width={150} />
            <Line line={18} height={11} width={200} />
          </View>
        </View>
      </Card>

      {/* As tall as the real header, which has a link on the right. */}
      <SectionHeader label="This month" right={<View style={{ height: 18 }} />} />
      <Card>
        <Line line={14} height={10} width={140} />
        <View style={{ marginTop: space(1) }}>
          <Line line={34} height={26} width={150} />
        </View>
        {[0, 1].map((i) => (
          <View key={i} style={{ marginTop: space(4) }}>
            <Line line={21} height={14} width={90} />
            <SkeletonBlock height={6} radius={3} style={{ marginTop: space(1.5) }} />
          </View>
        ))}
        <View style={{ marginTop: space(4) }}>
          <Line line={18} height={11} width={190} />
        </View>
      </Card>
    </View>
  );
}

const styles = StyleSheet.create({
  hero: { paddingTop: space(2) },
  chip: { paddingTop: space(2) },
  chart: { marginTop: space(2) },
  ranges: { flexDirection: 'row', gap: space(2), marginTop: space(2) },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: layout.minTouch + space(4),
    paddingHorizontal: layout.cardPad,
    paddingVertical: space(2.5),
  },
  rowText: { marginLeft: space(3) },
});
