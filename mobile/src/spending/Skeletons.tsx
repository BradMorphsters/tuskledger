/** Placeholders with the shape of what replaces them. */
import { StyleSheet, View } from 'react-native';
import Card from '../components/Card';
import SkeletonBlock from '../components/SkeletonBlock';
import { layout, space } from '../theme';

export function OverviewSkeleton() {
  return (
    <View accessible accessibilityLabel="Loading spending">
      <Card>
        <SkeletonBlock width={110} height={14} />
        <SkeletonBlock width={170} height={34} style={styles.hero} />
        <View style={styles.chips}>
          <SkeletonBlock width={130} height={26} radius={12} />
          <SkeletonBlock width={150} height={26} radius={12} />
        </View>
        <View style={styles.flows}>
          <SkeletonBlock width="38%" height={40} />
          <SkeletonBlock width="38%" height={40} />
        </View>
      </Card>
      <SkeletonBlock width={90} height={11} style={styles.heading} />
      <Card>
        <SkeletonBlock width={188} height={188} radius={94} style={styles.ring} />
        {[0, 1, 2, 3].map((i) => <SkeletonBlock key={i} height={36} style={styles.line} />)}
      </Card>
    </View>
  );
}

/** Top of the category and merchant pages. */
export function DetailSkeleton() {
  return (
    <View style={styles.detail} accessible accessibilityLabel="Loading">
      <Card>
        <SkeletonBlock width={110} height={14} />
        <SkeletonBlock width={170} height={34} style={styles.hero} />
        <SkeletonBlock width={180} height={26} radius={12} style={styles.hero} />
      </Card>
      <SkeletonBlock width={90} height={11} style={styles.heading} />
      <Card><SkeletonBlock height={150} /></Card>
    </View>
  );
}

const styles = StyleSheet.create({
  hero: { marginTop: space(2) },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: space(2), marginTop: space(3) },
  flows: { flexDirection: 'row', justifyContent: 'space-between', marginTop: space(6) },
  heading: { marginTop: space(6), marginBottom: space(2) },
  ring: { alignSelf: 'center', marginVertical: space(3) },
  line: { marginTop: space(4) },
  detail: { paddingHorizontal: layout.screenPad, paddingTop: space(2), marginBottom: space(4) },
});
