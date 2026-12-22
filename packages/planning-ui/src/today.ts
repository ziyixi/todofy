import type { PlanningTask } from './model';

/**
 * What Focus offers while today has no steps: the open tasks and steps due today, highest priority first and otherwise
 * as listed. A step whose task is offered is left out, since adding the task adds its next step. The Mac app's
 * TodayPlan.due answers the same (tasks/parity/fixtures/today.json).
 */
export function dueToday<T extends Pick<PlanningTask, 'id' | 'kind' | 'parentId' | 'due' | 'priority'>>(
  tasks: readonly T[],
  today: string,
): T[] {
  const due = tasks.filter((task) => task.due === today);
  const offered = new Set(due.map((task) => task.id));
  return due
    .filter((task) => task.kind !== 'step' || !offered.has(task.parentId))
    .toSorted((left, right) => right.priority - left.priority);
}
