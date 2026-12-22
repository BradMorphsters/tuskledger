/** Recurring: what bills and subscriptions cost, and which prices moved. */
import DocScreen from '../docs/DocScreen';
import RecurringBody from '../recurring/RecurringBody';
import Skeleton from '../recurring/Skeleton';

export default function RecurringScreen() {
  return (
    <DocScreen title="Recurring" doc="recurring" skeleton={<Skeleton label="Loading recurring bills" chart={150} />}>
      {(data) => <RecurringBody data={data} />}
    </DocScreen>
  );
}
