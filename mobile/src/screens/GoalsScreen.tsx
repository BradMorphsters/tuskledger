/** Goals: savings goals and how they are pacing, as the laptop judged them. */
import EmptyState from '../components/EmptyState';
import DocScreen from '../docs/DocScreen';
import GoalList from '../planning/GoalList';
import { PlanningSkeleton } from '../planning/parts';

export default function GoalsScreen() {
  return (
    <DocScreen title="Goals" doc="goals" skeleton={<PlanningSkeleton header={false} cards={[84, 170, 170]} />}>
      {(data) => (data.goals.length > 0 ? (
        <GoalList goals={data.goals} />
      ) : (
        <EmptyState
          icon="🎯"
          title="No goals yet"
          message="Create one on the laptop's Goals page, such as an emergency fund or a trip, and follow it here."
        />
      ))}
    </DocScreen>
  );
}
