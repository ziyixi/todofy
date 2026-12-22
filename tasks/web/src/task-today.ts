import type { FocusDay } from '@ziyixi/proto/tasks/ui/v1/focus_pb';
import { api, type Task } from './api';
import { shiftDate } from './dates';
import { isSchedulable } from './task-planning';

/** What "Do today in Focus" needs of a task, as a list or Plan holds it. */
export type TodayTask = Pick<Task, 'id' | 'name' | 'etag' | 'kind' | 'planningFlags'> & {
  /** Whether it has open children, whose steps are then read. */
  openChildren: boolean;
};
/** What goes into today's Focus: `standalone` when the task first becomes a Standalone action, `from` its later day. */
export interface TodayPick {
  id: string;
  standalone: boolean;
  from: string;
}

/**
 * What "Do today in Focus" puts into today's queue: a step, a Standalone or a Quick task itself; for a task with open
 * steps the first that is not there yet; any other task itself, as a Standalone action. Undefined when it is there
 * already. `days` are today's queue and the days after it: one planned later moves here. The Mac app's TodayPlan.pick
 * answers the same (tasks/parity/fixtures/today.json).
 */
export function pickToday(
  task: Pick<TodayTask, 'id' | 'kind' | 'planningFlags'>,
  children: readonly Pick<Task, 'id' | 'kind' | 'completed'>[],
  days: readonly Pick<FocusDay, 'day' | 'taskIds' | 'doneTaskIds'>[],
  today: string,
): TodayPick | undefined {
  const itself = isSchedulable(task);
  const steps = itself ? [] : children.filter((child) => child.kind === 'step' && !child.completed);
  const queuedOn = (id: string) =>
    days.find((day) => day.taskIds.includes(id) && !day.doneTaskIds.includes(id))?.day ?? '';
  const id = (steps.length ? steps.map((step) => step.id) : [task.id]).find((item) => queuedOn(item) !== today);
  return id === undefined ? undefined : { id, standalone: !itself && !steps.length, from: queuedOn(id) };
}

export const ALREADY_TODAY = 'Already planned for today in Focus';
/** The notice; `step` is the title of a step chosen for its task. */
export function plannedNotice(step = ''): string {
  return step ? `Next step planned for today in Focus: ${step}` : 'Planned for today in Focus';
}

function saveFlags(task: Pick<Task, 'name' | 'etag'>, planningFlags: string[]) {
  return api.updateTask({
    requestId: crypto.randomUUID(),
    etag: task.etag,
    task: { name: task.name, planningFlags },
    updateMask: { paths: ['planning_flags'] },
  });
}
function move(taskId: string, sourceDay: string, destinationDay: string) {
  return api.moveFocusStep({ requestId: crypto.randomUUID(), taskId, sourceDay, destinationDay });
}

/**
 * Puts the task, or its next step, into today's Focus, and answers the notice with the Undo that takes it out again.
 * Its date stays. When the day refuses it (20 steps), a task made Standalone for it goes back as it was.
 */
export async function planToday(
  task: TodayTask,
  today: string,
): Promise<{ notice: string; undo?: () => Promise<void> }> {
  const reads = !isSchedulable(task) && task.openChildren;
  const [{ days }, children] = await Promise.all([
    api.listFocusDays({ startDay: today, endDay: shiftDate(today, 6) }),
    reads ? api.listTasks({ parentId: task.id, pageSize: 100 }).then((page) => page.tasks) : [],
  ]);
  const pick = pickToday(task, children, days, today);
  if (!pick) return { notice: ALREADY_TODAY };
  const saved = pick.standalone ? await saveFlags(task, [...task.planningFlags, 'task']) : undefined;
  const restore = async () => {
    if (saved) await saveFlags(saved, task.planningFlags);
  };
  try {
    await move(pick.id, pick.from, today);
  } catch (reason) {
    // The refusal is what the owner reads, not a failed restore.
    await restore().catch(() => {});
    throw reason;
  }
  return {
    notice: plannedNotice(children.find((child) => child.id === pick.id)?.title),
    undo: async () => {
      await move(pick.id, today, pick.from);
      await restore();
    },
  };
}
