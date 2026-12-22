/**
 * DocScreen — a pushed screen for one laptop document. Draws the skeleton,
 * the "nothing here" state and the freshness line; the caller draws the
 * document. Pull-to-refresh fetches it again.
 *
 *   <DocScreen title="Goals" doc="goals">
 *     {(data) => <GoalList goals={data.goals} />}
 *   </DocScreen>
 */
import type { ReactNode } from 'react';
import { Text, View } from 'react-native';
import Card from '../components/Card';
import EmptyState from '../components/EmptyState';
import Screen from '../components/Screen';
import SkeletonBlock from '../components/SkeletonBlock';
import { formatRelative, space, useTheme } from '../theme';
import { missingCopy } from './logic';
import { useDoc, useDocsStore } from './store';
import type { DocData, DocKey } from './types';

interface Props<K extends DocKey> {
  title: string;
  doc: K;
  /** Called only once there is a document. Not a component: no hooks inside. */
  children: (data: DocData[K]) => ReactNode;
  /** Header buttons; use HeaderButton. */
  actions?: ReactNode;
  /** Replaces the default placeholder. */
  skeleton?: ReactNode;
}

export default function DocScreen<K extends DocKey>({ title, doc, children, actions, skeleton }: Props<K>) {
  const { data, fetchedAt, state } = useDoc(doc);
  const support = useDocsStore((s) => s.support);
  const { type } = useTheme();
  let body: ReactNode;
  if (data) {
    body = (
      <>
        <Text style={[type.small, { marginBottom: space(3) }]}>{`As of ${formatRelative(fetchedAt)}`}</Text>
        {children(data)}
      </>
    );
  } else if (state === 'loading') {
    body = skeleton ?? <DocSkeleton />;
  } else {
    body = <EmptyState {...missingCopy(support)} />;
  }
  return (
    <Screen title={title} actions={actions}>
      {body}
    </Screen>
  );
}

function DocSkeleton() {
  return (
    <View accessible accessibilityLabel="Loading">
      <SkeletonBlock width={110} height={12} />
      <SkeletonBlock width={210} height={38} style={{ marginTop: space(4) }} />
      <SkeletonBlock width={180} height={16} style={{ marginTop: space(2), marginBottom: space(6) }} />
      <Card>
        <View style={{ gap: space(5) }}>
          {[0, 1, 2, 3].map((i) => (
            <View key={i} style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
              <SkeletonBlock width="45%" height={18} />
              <SkeletonBlock width="25%" height={18} />
            </View>
          ))}
        </View>
      </Card>
    </View>
  );
}
