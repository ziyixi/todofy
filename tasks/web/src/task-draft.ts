import type { Catalog, Task, TaskDraft } from './api';
import type { PlanningDraft } from './task-planning';
import type { Attempt } from './useRetriedWrite';

/** A new task's form with the page's defaults (project, date, label): no project, priority 4, no date. */
export function newDraft(defaults: Partial<TaskDraft> = {}): TaskDraft {
  return {
    title: '',
    description: '',
    projectId: '',
    sectionId: '',
    parentId: '',
    labelIds: [],
    priority: 4,
    dueDate: '',
    dueDatetime: '',
    dueTimezone: '',
    deadline: '',
    durationMinutes: 0,
    recurrence: '',
    kind: 'task',
    effort: '',
    keyResultId: '',
    ...defaults,
  };
}

/** A saved task's form. A Step inherits its goal, so its form has none. */
export function taskDraft(task: Task): TaskDraft {
  return {
    title: task.title,
    description: task.description,
    projectId: task.projectId,
    sectionId: task.sectionId,
    parentId: task.parentId,
    labelIds: task.labelIds,
    priority: task.priority,
    dueDate: task.dueDate,
    dueDatetime: task.dueDatetime,
    dueTimezone: task.dueTimezone || '',
    deadline: task.deadline,
    durationMinutes: task.durationMinutes,
    recurrence: task.recurrence,
    kind: task.kind || 'task',
    effort: task.effort || '',
    ...(task.kind !== 'step' && { keyResultId: task.keyResultId }),
  };
}

/** What a task's form writes: its content and, where the form has it, its planning. */
export interface TaskForm {
  draft: TaskDraft;
  planning?: PlanningDraft;
}

/** A new task that was closed before it was added, kept in memory (never on disk) for the next Add task. */
export interface KeptDraft extends TaskForm {
  /** Its planning, once the dialog changed it, or the phone's Quick add made it Standalone to keep a typed time. */
  planning?: PlanningDraft;
  /** The add whose answer was lost: the task may be there already, so the next add starts from it. */
  lost?: Attempt<TaskForm, Task>;
  /** The title of the draft's goal, for the goal picker. */
  goalTitle?: string;
}

/** Add task on a day of Upcoming's board goes over a kept draft's date: its time belonged to the old one. */
export function onBoardDay(dueDate: string): Pick<TaskDraft, 'dueDate' | 'dueDatetime' | 'dueTimezone'> {
  return { dueDate, dueDatetime: '', dueTimezone: '' };
}

/** Whether closing a new task would lose something typed. A date or project alone comes from the page. */
export function worthKeeping(draft: Pick<TaskDraft, 'title' | 'description'>): boolean {
  return Boolean(draft.title.trim() || draft.description.trim());
}

/** Whether two values of a task's field are the same; label lists compare by their IDs. */
export function sameValue(left: unknown, right: unknown): boolean {
  if (Array.isArray(left) && Array.isArray(right))
    return left.length === right.length && left.every((item, index) => item === right[index]);
  return left === right;
}

/** Whether every field of `draft` equals the task's, so a save would write nothing. */
export function sameContent(draft: Partial<TaskDraft>, task: Partial<TaskDraft>): boolean {
  return Object.entries(draft).every(([field, value]) => sameValue(value, task[field as keyof TaskDraft]));
}

/** Fields that only make sense together: where a task is, and when it is due. */
const TOGETHER = [
  ['projectId', 'sectionId', 'parentId'],
  ['dueDate', 'dueDatetime', 'dueTimezone', 'recurrence'],
] as const;
const EDITED = [...Object.keys(newDraft()), 'stage', 'area', 'leadDays', 'planningFlags'] as const;

/**
 * What the Undo of a details save writes back: the values before the save of every field that the answer shows
 * changed, with a place or a schedule as a whole. Empty when the save changed nothing.
 */
export function valuesToRestore(before: Task, after: Task): Partial<Task> {
  const fields = EDITED.filter((field) => field !== 'keyResultId' || before.kind !== 'step') as (keyof Task)[];
  const changed = new Set(fields.filter((field) => !sameValue(before[field], after[field])));
  for (const group of TOGETHER)
    if (group.some((field) => changed.has(field))) for (const field of group) changed.add(field);
  return Object.fromEntries([...changed].map((field) => [field, before[field]]));
}

/** Where a new task went, for its notice: "Added to Work", or "Added to Work › Drafts" in a section. */
export function addedNotice(
  task: Pick<Task, 'projectId' | 'sectionId'>,
  catalog: Pick<Catalog, 'projects' | 'sections'>,
) {
  const project =
    catalog.projects.find((item) => item.id === task.projectId) ?? catalog.projects.find((item) => item.inbox);
  const section = catalog.sections.find((item) => item.id === task.sectionId);
  return `Added to ${[project?.title || 'Inbox', section?.title].filter(Boolean).join(' › ')}`;
}
