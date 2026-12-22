/** Placeholder with the shape of these screens: headline, chart, rows. */
import { View } from 'react-native';
import Card from '../components/Card';
import SkeletonBlock from '../components/SkeletonBlock';
import { space } from '../theme';

export default function Skeleton({ label, chart, segmented = false }: {
  label: string;
  /** Height of the block under the headline. */
  chart: number;
  segmented?: boolean;
}) {
  return (
    <View accessible accessibilityLabel={label}>
      <SkeletonBlock width={110} height={12} />
      {segmented ? <SkeletonBlock height={40} radius={12} style={{ marginTop: space(4) }} /> : null}
      <SkeletonBlock width={150} height={12} style={{ marginTop: space(5) }} />
      <SkeletonBlock width={180} height={36} style={{ marginTop: space(2) }} />
      <SkeletonBlock width={210} height={14} style={{ marginTop: space(2) }} />
      <SkeletonBlock height={chart} radius={16} style={{ marginTop: space(6), marginBottom: space(6) }} />
      <Card>
        <View style={{ gap: space(5) }}>
          {[0, 1, 2, 3].map((i) => (
            <View key={i} style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
              <View style={{ width: '50%', gap: space(1.5) }}>
                <SkeletonBlock height={16} />
                <SkeletonBlock width="70%" height={12} />
              </View>
              <SkeletonBlock width={70} height={16} />
            </View>
          ))}
        </View>
      </Card>
    </View>
  );
}
