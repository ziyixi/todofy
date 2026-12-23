import { recurrenceRule, validDate, validTimezone, localDate } from '@ziyixi/task-dates';
import type { Task } from '@ziyixi/proto/tasks/ui/v1/task_pb';
import type { TaskRow } from './model.ts';
import { checkedId } from './model.ts';
import { invalid, precondition, storage } from './errors.ts';

export function taskValues(
  task: Task,
): Omit<TaskRow, 'id' | 'revision' | 'created_at' | 'updated_at' | 'deleted_at' | 'completed' | 'completed_at'> {
  return {
    title: task.title.trim(),
    description: task.description,
    project_id: task.projectId,
    section_id: task.sectionId,
    parent_id: task.parentId,
    label_ids: JSON.stringify([...new Set(task.labelIds)]),
    priority: task.priority || 4,
    sort_order: task.sortOrder ?? 0,
    due_date: task.dueDate,
    due_datetime: task.dueDatetime,
    due_timezone: task.dueTimezone,
    deadline: task.deadline,
    duration_minutes: task.durationMinutes,
    recurrence: task.recurrence.trim(),
    kind: task.kind || 'task',
    effort: task.effort || '',
    stage: task.stage || 'none',
    committed_week: '',
    area: task.area || 'unassigned',
    lead_days: task.leadDays,
    planning_flags: JSON.stringify(task.planningFlags),
    key_result_id: task.keyResultId,
  };
}
/** In UTF-16 code units. */
export const MAX_TITLE = 500;
export const MAX_DESCRIPTION = 16_000;
/** Refuses a text over its limit, with both numbers for the one who has to shorten it. */
function checkLength(field: string, text: string, limit: number): void {
  if (text.length <= limit) return;
  const count = (value: number) => value.toLocaleString('en-US');
  invalid(`The ${field} is too long: ${count(text.length)} of ${count(limit)} characters.`);
}

/** Kind, effort, a Step's parent and Key Result, the title, description and position. */
function checkShape(row: TaskRow): void {
  if (!['task', 'step'].includes(row.kind || 'task') || !['', 'deep', 'shallow'].includes(row.effort || ''))
    invalid('Choose a task or step and a valid effort preference');
  if (row.kind === 'step' && row.key_result_id) invalid('A Step inherits its direct parent Key Result');
  if (row.kind === 'step' && !row.parent_id) invalid('A step needs a parent task');
  if (!row.title) invalid('A task needs a name.');
  checkLength('name', row.title, MAX_TITLE);
  checkLength('description', row.description, MAX_DESCRIPTION);
  if (
    !Number.isFinite(row.sort_order) ||
    !Number.isInteger(row.priority) ||
    row.priority < 1 ||
    row.priority > 4 ||
    !Number.isInteger(row.duration_minutes) ||
    row.duration_minutes < 0 ||
    row.duration_minutes > 10080
  )
    invalid();
}

/** Calendar dates, a timed date that agrees with its zone, and a supported recurrence. */
function checkDates(row: TaskRow): void {
  for (const date of [row.due_date, row.deadline]) if (date && !validDate(date)) invalid('Invalid calendar date');
  if (row.due_datetime) {
    const timestamp = Date.parse(row.due_datetime);
    if (
      !row.due_date ||
      !/^\d{4}-\d\d-\d\dT/.test(row.due_datetime) ||
      !Number.isFinite(timestamp) ||
      !validTimezone(row.due_timezone) ||
      localDate(timestamp, row.due_timezone) !== row.due_date
    )
      invalid('Timed date and timezone must agree');
  } else if (row.due_timezone) invalid('Timezone needs a timed date');
  if (row.recurrence) {
    try {
      recurrenceRule(row.recurrence, row.due_date);
    } catch {
      invalid('Unsupported recurrence; choose an explicit supported rule');
    }
  }
}

export function validateTaskFields(row: TaskRow): string[] {
  checkShape(row);
  checkDates(row);
  const labels = JSON.parse(row.label_ids) as string[];
  if (labels.length > 30) invalid('Too many labels');
  for (const id of [row.project_id, row.section_id, row.parent_id, ...labels]) if (id) checkedId(id);
  return labels;
}

/** The live, unarchived project, section, parent and labels the row names, read in one batch. */
async function checkReferences(db: D1Database, row: TaskRow, labels: string[], old?: TaskRow): Promise<void> {
  const checks: D1PreparedStatement[] = [];
  if (row.project_id)
    checks.push(
      db
        .prepare(
          `WITH RECURSIVE ancestors(id,parent_id,archived) AS (SELECT id,parent_id,archived FROM projects WHERE id=? AND deleted_at IS NULL UNION ALL SELECT p.id,p.parent_id,p.archived FROM projects p JOIN ancestors a ON p.id=a.parent_id WHERE p.deleted_at IS NULL) SELECT id FROM ancestors WHERE id=? AND NOT EXISTS(SELECT 1 FROM ancestors WHERE archived=1)`,
        )
        .bind(row.project_id, row.project_id),
    );
  if (row.section_id)
    checks.push(
      db
        .prepare('SELECT id FROM sections WHERE id=? AND project_id=? AND deleted_at IS NULL AND archived=0')
        .bind(row.section_id, row.project_id),
    );
  if (row.parent_id) {
    const open = old?.parent_id === row.parent_id ? '' : ' AND completed=0';
    checks.push(
      db
        .prepare(`SELECT id FROM tasks WHERE id=? AND project_id=? AND deleted_at IS NULL AND kind='task'${open}`)
        .bind(row.parent_id, row.project_id),
    );
  }
  if (labels.length)
    checks.push(
      db
        .prepare('SELECT id FROM labels WHERE deleted_at IS NULL AND id IN (SELECT value FROM json_each(?))')
        .bind(row.label_ids),
    );
  if (!checks.length) return;
  const results = await storage(() => db.batch(checks));
  for (const [index, result] of results.entries()) {
    const expected = labels.length && index === results.length - 1 ? labels.length : 1;
    if (result.results.length !== expected) precondition('A task reference is missing or archived');
  }
}

async function checkAncestors(db: D1Database, row: TaskRow): Promise<void> {
  const ancestors = await storage(() =>
    db
      .prepare(
        `WITH RECURSIVE ancestors(id,parent_id,depth) AS (
      SELECT id,parent_id,1 FROM tasks WHERE id=? UNION ALL SELECT t.id,t.parent_id,a.depth+1 FROM tasks t JOIN ancestors a ON t.id=a.parent_id WHERE a.depth<32
    ) SELECT id,depth FROM ancestors`,
      )
      .bind(row.parent_id)
      .all<{ id: string; depth: number }>(),
  );
  if (ancestors.results.some((a) => a.id === row.id || a.depth >= 32))
    invalid('Task hierarchy would contain a cycle or exceed 32 levels');
}

/** The Key Result the row counts toward: a Step's parent's, else its own; null when it has none. */
function linkedKeyResult(db: D1Database, row: TaskRow): Promise<{ id: string; title: string | null } | null> {
  if (row.kind === 'step')
    return storage(() =>
      db
        .prepare(
          `SELECT p.key_result_id AS id,k.title FROM tasks p LEFT JOIN key_results k
          ON k.id=p.key_result_id AND k.deleted_at IS NULL WHERE p.id=? AND p.deleted_at IS NULL`,
        )
        .bind(row.parent_id)
        .first<{ id: string; title: string | null }>(),
    );
  if (!row.key_result_id) return Promise.resolve(null);
  return storage(() =>
    db
      .prepare('SELECT id,title FROM key_results WHERE id=? AND deleted_at IS NULL')
      .bind(row.key_result_id)
      .first<{ id: string; title: string | null }>(),
  );
}

/** `old` is the stored row of an update: a child keeps its place under a parent that was completed since. */
export async function validateTask(db: D1Database, row: TaskRow, old?: TaskRow): Promise<void> {
  const labels = validateTaskFields(row);
  await checkReferences(db, row, labels, old);
  if (row.parent_id) await checkAncestors(db, row);
  if (!old || row.key_result_id !== old.key_result_id || row.parent_id !== old.parent_id || row.kind !== old.kind) {
    const linked = await linkedKeyResult(db, row);
    row.effective_key_result_id = linked?.id ?? '';
    row.key_result_title = linked?.title ?? '';
  }
  if (row.kind === 'step') {
    const child = await storage(() =>
      db.prepare('SELECT id FROM tasks WHERE parent_id=? AND deleted_at IS NULL LIMIT 1').bind(row.id).first(),
    );
    if (child) precondition('A task with children cannot become a step');
  }
}
