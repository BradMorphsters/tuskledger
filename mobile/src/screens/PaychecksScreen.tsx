/** Paychecks: the next payday, each schedule, and pay by month. */
import DocScreen from '../docs/DocScreen';
import PaychecksBody from '../paychecks/PaychecksBody';
import Skeleton from '../recurring/Skeleton';

export default function PaychecksScreen() {
  return (
    <DocScreen title="Paychecks" doc="paychecks" skeleton={<Skeleton label="Loading paychecks" chart={170} />}>
      {(data) => <PaychecksBody data={data} />}
    </DocScreen>
  );
}
