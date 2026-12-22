import type { Section } from '@ziyixi/proto/tasks/ui/v1/task_pb';
import type { Task } from './api';

export type GroupBy = 'none' | 'date' | 'section' | 'today';

/** The group a task is in: its day, its section, or on Today overdue or not, once something is (`late`). */
function groupKey(task: Task, groupBy: GroupBy, today: string, late: boolean) {
  if (groupBy === 'section') return task.sectionId;
  const due = task.dueDate || task.dueDatetime.slice(0, 10);
  if (groupBy === 'date') return due || 'No date';
  if (!late) return '';
  return due !== '' && due < today ? 'Overdue' : 'Today';
}

/** Whether a group holds overdue tasks: Today's Overdue, or a day of Upcoming before `today`. */
export function isOverdueGroup(key: string, groupBy: GroupBy, today: string) {
  if (groupBy === 'today') return key === 'Overdue';
  return groupBy === 'date' && key !== 'No date' && key < today;
}

/** The notice after an overdue group's tasks moved to another date. */
export function rescheduledNotice(count: number) {
  return `${count} overdue ${count === 1 ? 'task' : 'tasks'} rescheduled`;
}

/**
 * The list's groups in order: a project's tasks without a section, then each of its `sections`, with or without tasks;
 * Upcoming's days, No date last; Today's overdue tasks before today's.
 */
export function groupTasks(tasks: Task[], groupBy: GroupBy, today: string, sections: Section[]): [string, Task[]][] {
  const result = new Map<string, Task[]>();
  // feature: view.today.overdue
  const late = groupBy === 'today' && tasks.some((task) => groupKey(task, groupBy, today, true) === 'Overdue');
  if (groupBy === 'section') {
    if (tasks.some((task) => !task.sectionId)) result.set('', []);
    for (const section of sections) if (!section.archived) result.set(section.id, []);
  }
  for (const task of tasks) {
    const key = groupKey(task, groupBy, today, late);
    result.set(key, [...(result.get(key) ?? []), task]);
  }
  const groups = [...result];
  if (late) groups.sort(([left], [right]) => Number(right === 'Overdue') - Number(left === 'Overdue'));
  if (groupBy === 'date')
    groups.sort(([left], [right]) => {
      if (left === right) return 0;
      if (left === 'No date') return 1;
      if (right === 'No date') return -1;
      return left.localeCompare(right);
    });
  return groups;
}
