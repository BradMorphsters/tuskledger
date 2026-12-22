/**
 * The shared detail sheet, wired to the current stack: each link closes the
 * sheet first (it is a Modal, so a push would open underneath), then
 * pushes. `hide` drops the link to the page the user is already on.
 */
import TransactionDetailSheet from '../components/TransactionDetailSheet';
import type { TransactionRow } from '../db/queries';
import { monthOf } from './months';
import { flowOf } from './sql';
import { useOpen } from './useOpen';

interface Props {
  tx: TransactionRow | null;
  onClose(): void;
  hide?: 'merchant' | 'category';
}

export default function TransactionSheet({ tx, onClose, hide }: Props) {
  const open = useOpen();
  return (
    <TransactionDetailSheet
      tx={tx}
      onClose={onClose}
      onFilterAccount={(accountId) => {
        onClose();
        open.transactions({ accountId, title: tx?.account_label || undefined });
      }}
      onOpenMerchant={hide === 'merchant' ? undefined : (merchant) => {
        onClose();
        open.merchant(merchant, tx ? { flow: flowOf(tx) } : {});
      }}
      onOpenCategory={hide === 'category' ? undefined : (category) => {
        onClose();
        open.category(category, tx ? { flow: flowOf(tx), month: monthOf(tx.date) } : {});
      }}
    />
  );
}
