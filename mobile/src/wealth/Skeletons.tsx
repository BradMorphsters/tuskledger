/** Loading placeholders, sized like the content they stand in for. */
import { View } from 'react-native';
import Card from '../components/Card';
import SkeletonBlock from '../components/SkeletonBlock';
import { layout, space } from '../theme';
import { HERO_CHART_HEIGHT } from './NetWorthHero';

function Label() {
  return (
    <SkeletonBlock
      width={100}
      height={12}
      style={{ marginTop: space(6), marginBottom: space(2) }}
    />
  );
}

function Rows({ count }: { count: number }) {
  return (
    <Card>
      <View style={{ gap: space(5) }}>
        {Array.from({ length: count }, (_, i) => (
          <View key={i} style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
            <SkeletonBlock width="45%" height={18} />
            <SkeletonBlock width="25%" height={18} />
          </View>
        ))}
      </View>
    </Card>
  );
}

export function WealthSkeleton() {
  return (
    <View accessible accessibilityLabel="Loading">
      <SkeletonBlock height={40} radius={12} style={{ marginTop: space(2) }} />
      <SkeletonBlock width={90} height={12} style={{ marginTop: space(5) }} />
      <SkeletonBlock width={210} height={38} style={{ marginTop: space(2) }} />
      <SkeletonBlock width={180} height={24} style={{ marginTop: space(2) }} />
      <SkeletonBlock height={HERO_CHART_HEIGHT} style={{ marginTop: space(3) }} />
      <SkeletonBlock height={layout.minTouch + 4} radius={12} style={{ marginTop: space(3) }} />
      <Label />
      <Rows count={2} />
      <Label />
      <Rows count={4} />
    </View>
  );
}

export function InvestmentsSkeleton() {
  return (
    <View
      accessible
      accessibilityLabel="Loading"
      style={{ paddingHorizontal: layout.screenPad, paddingTop: space(4) }}>
      <SkeletonBlock width={110} height={12} />
      <SkeletonBlock width={210} height={38} style={{ marginTop: space(2) }} />
      <SkeletonBlock width={180} height={24} style={{ marginTop: space(2) }} />
      <Label />
      <SkeletonBlock height={320} radius={layout.cardRadius} />
      <Label />
      <Rows count={4} />
    </View>
  );
}

export function HoldingSkeleton() {
  return (
    <View accessible accessibilityLabel="Loading" style={{ paddingTop: space(2) }}>
      <SkeletonBlock width={160} height={18} />
      <SkeletonBlock width={210} height={38} style={{ marginTop: space(2) }} />
      <SkeletonBlock width={180} height={24} style={{ marginTop: space(2) }} />
      <Label />
      <Rows count={4} />
      <Label />
      <Rows count={3} />
    </View>
  );
}
