import { api, changedElsewhere, ReadAgain, type Task, type TaskDraft } from './api';
import { dateLabel } from './dates';
import { sameValue, taskDraft, type TaskForm } from './task-draft';
import { planningDraft, TASK_OPTIONS, type PlanningDraft } from './task-planning';

/** Values that are changed as a whole, and what the refusal calls them when both sides changed them. */
interface Part<Values> {
  fields: (keyof Values)[];
  says: (task: Task) => string;
}
const quoted = (text: string) => (text ? `“${text.length > 80 ? `${text.slice(0, 80)}…` : text}”` : 'removed');
const day = (date: string) => dateLabel(date) || 'removed';
const CONTENT: Part<TaskDraft>[] = [
  { fields: ['title'], says: (task) => `name ${quoted(task.title)}` },
  { fields: ['description'], says: (task) => `description ${quoted(task.description)}` },
  { fields: ['projectId', 'sectionId', 'parentId'], says: () => 'project' },
  { fields: ['labelIds'], says: () => 'labels' },
  { fields: ['priority'], says: (task) => `priority ${task.priority}` },
  { fields: ['dueDate', 'dueDatetime', 'dueTimezone', 'recurrence'], says: (task) => `date ${day(task.dueDate)}` },
  { fields: ['deadline'], says: (task) => `deadline ${day(task.deadline)}` },
  { fields: ['durationMinutes'], says: () => 'estimate' },
  { fields: ['kind'], says: () => 'kind' },
  { fields: ['effort'], says: () => 'effort' },
  { fields: ['keyResultId'], says: (task) => `goal ${quoted(task.keyResultTitle)}` },
];
const PLANNING: Part<PlanningDraft>[] = [
  { fields: ['stage', ...TASK_OPTIONS.map(([field]) => field)], says: () => 'planning' },
  { fields: ['area'], says: () => 'area' },
  { fields: ['leadDays'], says: () => 'start ahead' },
];

/** `mine` where it differs from `base`, else `fresh`; `both` are the parts that were changed to different values. */
function mergeParts<Values extends object>(parts: Part<Values>[], mine: Values, base: Values, fresh: Values) {
  const merged = { ...fresh };
  const both: Part<Values>[] = [];
  for (const part of parts) {
    const same = (left: Values, right: Values) => part.fields.every((field) => sameValue(left[field], right[field]));
    if (same(mine, base)) continue;
    if (!same(fresh, base) && !same(fresh, mine)) both.push(part);
    for (const field of part.fields) merged[field] = mine[field];
  }
  return { merged, both };
}

/** The form's own changes to `base`, over the task as it is now; `both`: what the two changed differently. */
export function mergeForm(form: TaskForm, base: Task, fresh: Task): { form: TaskForm; both: string[] } {
  const content = mergeParts(CONTENT, form.draft, taskDraft(base), taskDraft(fresh));
  const planning = form.planning && mergeParts(PLANNING, form.planning, planningDraft(base), planningDraft(fresh));
  return {
    form: { draft: content.merged, planning: planning?.merged },
    both: [...content.both, ...(planning?.both ?? [])].map((part) => part.says(fresh)),
  };
}

/** Takes the task as it was read again, with the form that now goes over it. */
type Hold = (task: Task, form: TaskForm) => void;

/** Reads a task again that changed elsewhere and puts the form's changes over it; `refusal` tells the owner. */
export async function readMerged(form: TaskForm, base: Task, hold: Hold) {
  const task = await api.getTask({ name: base.name });
  const merged = mergeForm(form, base, task);
  hold(task, merged.form);
  const refusal = merged.both.length
    ? new ReadAgain(`Another device changed this too: ${merged.both.join(', ')}. Save again to keep yours instead.`)
    : new ReadAgain();
  return { ...merged, task, refusal };
}

/**
 * Writes the form over the task as it was read (`base`). When that changed elsewhere since, the form's own changes go
 * over what the task is now: at once, or on the next save when both changed the same thing, since the owner has to
 * see the other value first.
 */
export async function writeMerged(
  form: TaskForm,
  base: Task,
  write: (form: TaskForm, base: Task) => Promise<Task>,
  hold: Hold,
): Promise<Task> {
  try {
    return await write(form, base);
  } catch (reason) {
    if (!changedElsewhere(reason)) throw reason;
  }
  const now = await readMerged(form, base, hold);
  if (now.both.length) throw now.refusal;
  try {
    return await write(now.form, now.task);
  } catch (reason) {
    throw changedElsewhere(reason) ? new ReadAgain() : reason;
  }
}
