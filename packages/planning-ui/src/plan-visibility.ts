import { dependencyIndex, isWaiting } from './dependencies';
import { taskAncestors } from './domain';
import type { PlanState, PlanningTask } from './model';

interface PlanVisibility {
  tasks: PlanningTask[];
  hidden: Set<string>;
  /** The hidden tasks that wait themselves; the other hidden ones are beneath one that does. */
  waiting: Set<string>;
}
const views = new WeakMap<PlanState['dependencies'], WeakMap<PlanState['tasks'], PlanVisibility>>();

/**
 * Plan hides waiting tasks and their descendants everywhere but in Review's Blocked lane (boardLanes); the complete
 * snapshot stays available to it and to Focus.
 */
export function planVisibility(plan: Pick<PlanState, 'tasks' | 'dependencies'>): PlanVisibility {
  let byTasks = views.get(plan.dependencies);
  if (!byTasks) {
    byTasks = new WeakMap();
    views.set(plan.dependencies, byTasks);
  }
  const saved = byTasks.get(plan.tasks);
  if (saved) return saved;
  const index = dependencyIndex(plan);
  const waiting = new Set(
    plan.tasks
      .filter((task) => isWaiting(task, index) || Boolean(task.planningFlags?.includes('blocked')))
      .map((task) => task.id),
  );
  const hidden = new Set<string>();
  const tasks = plan.tasks.filter((task) => {
    if (waiting.has(task.id) || taskAncestors(task, plan.tasks).some((parent) => waiting.has(parent.id))) {
      hidden.add(task.id);
      return false;
    }
    return true;
  });
  const visible = { tasks, hidden, waiting };
  byTasks.set(plan.tasks, visible);
  return visible;
}
