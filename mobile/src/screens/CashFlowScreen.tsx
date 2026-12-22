/** Cash flow: where the balance is heading, and the month day by day. */
import CashFlowBody from '../cashflow/CashFlowBody';
import DocScreen from '../docs/DocScreen';
import Skeleton from '../recurring/Skeleton';

export default function CashFlowScreen() {
  return (
    <DocScreen title="Cash flow" doc="cashflow" skeleton={<Skeleton label="Loading cash flow" chart={190} segmented />}>
      {(data) => <CashFlowBody data={data} />}
    </DocScreen>
  );
}
