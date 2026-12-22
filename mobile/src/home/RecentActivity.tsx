/** The latest transactions. A row opens its details, "See all" the full list. */
import { memo } from 'react';
import { StyleSheet, View } from 'react-native';
import Card from '../components/Card';
import SectionHeader from '../components/SectionHeader';
import TransactionRow from '../components/TransactionRow';
import type { TransactionRow as Tx } from '../db/queries';
import { layout, makeStyles } from '../theme';
import { SectionAction } from './parts';

interface Props {
  recent: Tx[];
  onOpen: (tx: Tx) => void;
  onSeeAll: () => void;
}

function RecentActivity({ recent, onOpen, onSeeAll }: Props) {
  const styles = useStyles();
  if (recent.length === 0) return null;
  return (
    <>
      <SectionHeader
        label="Recent activity"
        right={<SectionAction label="See all" spoken="See all transactions" onPress={onSeeAll} />}
      />
      <Card padded={false}>
        {recent.map((tx, i) => (
          <View key={tx.id} style={[styles.row, i > 0 && styles.divider]}>
            <TransactionRow tx={tx} showAccount={false} onPress={() => onOpen(tx)} />
          </View>
        ))}
      </Card>
    </>
  );
}

export default memo(RecentActivity);

const useStyles = makeStyles(({ colors }) => ({
  row: { paddingHorizontal: layout.cardPad },
  divider: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border },
}));
