import { updatePaths } from '@ziyixi/proto/field-mask';
import { create } from '@ziyixi/proto/protobuf';
import { EmptySchema } from '@ziyixi/proto/protobuf/wkt';
import { TaskSchema, type Task } from '@ziyixi/proto/tasks/ui/v1/task_pb';
import type {
  CreateTaskRequest,
  UpdateTaskRequest,
  DeleteTaskRequest,
  CompleteTaskRequest,
  ReopenTaskRequest,
  UndeleteTaskRequest,
} from '@ziyixi/proto/tasks/ui/v1/tasks_ui_service_pb';
import { fromWire, toWire } from '@ziyixi/proto/wire-json';
import {
  addDays,
  advanceOccurrence,
  clampMonthEnd,
  daysBetween,
  localDate,
  previewDate,
  recurrenceAnchor,
  withoutRepeatEnd,
  type TaskDate,
} from '@ziyixi/task-dates';
import { checkedId, prerequisiteDone, resourceId, taskColumns, taskMessage, type TaskRow } from './model.ts';
import { conflict, invalid, missing, precondition, storage } from './errors.ts';
import { commit, fingerprint, replay, type RequestHash } from './receipts.ts';
import { getTask } from './task-read.ts';
import { taskValues, validateTask } from './task-validation.ts';
import { LAST_PLACE, leftPlace, moveTaskDescendants, siblingList, unnamedPlace } from './task-moves.ts';
import { checkedDay, commitChecked, type Check } from './focus.ts';
import { COUNT_UP_SECONDS } from './focus-ask.ts';
import { plannedRow, planningWeekId } from './planning.ts';
import { readMovedReset } from './commitment-reset.ts';
import { dependencyUpdate, restorableDependencies, restoreDependencies } from './task-dependencies.ts';
import { selectableKeyResult } from './goal-validation.ts';

/** Every column a task write stores: the client's fields and the week a commitment is for. */
const storedColumns = [...taskColumns, 'committed_week'] as const;
/** The planning columns of a new task, before its own values. */
const unplanned = {
  stage: 'none',
  committed_week: '',
  area: 'unassigned',
  lead_days: 0,
  planning_flags: '[]',
  deadline: '',
  due_date: '',
  recurrence: '',
};

function result(text: string) {
  return fromWire(TaskSchema, JSON.parse(text)).message;
}
function serialize(row: TaskRow, today: string): string {
  return JSON.stringify(toWire(TaskSchema, taskMessage(row, today)));
}
function checkEtag(row: TaskRow, etag: string): void {
  if (!etag) invalid('An etag is required');
  if (String(row.revision) !== etag) conflict();
}
/**
 * Freezes what a batch decided about a task (its place, its completed children) into the request's receipt, which
 * storedResult() then answers with, as every replay does.
 */
function settleReceipt(db: D1Database, id: string, requestId: string): D1PreparedStatement {
  return db
    .prepare(
      `UPDATE requests SET response=json_set(response,'$.sort_order',(SELECT sort_order FROM tasks WHERE id=?),
      '$.completed_child_count',(SELECT count(*) FROM tasks WHERE parent_id=? AND deleted_at IS NULL AND completed=1))
      WHERE id=?`,
    )
    .bind(id, id, requestId);
}
async function storedResult(db: D1Database, requestId: string, hash: RequestHash) {
  const stored = await replay(db, requestId, hash);
  if (stored === null) throw new Error('Committed task receipt is missing');
  return result(stored);
}
const subtree = `WITH RECURSIVE descendants(id) AS (SELECT id FROM tasks WHERE id=? AND deleted_at IS NULL UNION ALL SELECT t.id FROM tasks t JOIN descendants d ON t.parent_id=d.id WHERE t.deleted_at IS NULL)`;
/** The timer's session when it times the completed task or one of its descendants, up to the bound day. */
const relatedTimer = `focus_timer WHERE id='timer' AND state<>'idle' AND day<=? AND task_id IN (SELECT id FROM descendants)`;

/**
 * Keep the first membership even after the task leaves this week or commits to a later one. A commitment is in the
 * calendar's week it is written in, and a Saturday's for the week after in that one. Around a reset the owner moved,
 * collectDay adds the later weeks an open one stays in. Only a choice (`chosen`) counts completed work, or a week ahead.
 */
function recordCommitment(
  db: D1Database,
  row: TaskRow,
  today: string,
  now: number,
  chosen: boolean,
): D1PreparedStatement[] {
  const calendar = planningWeekId(today);
  const ahead = today === addDays(calendar, 5) && row.committed_week === addDays(calendar, 7);
  if (row.stage !== 'committed' || !row.committed_week || (!chosen && (row.completed || ahead))) return [];
  return [
    db
      .prepare('INSERT OR IGNORE INTO gtd_week_commitments(week_start,task_id,created_at) VALUES(?,?,?)')
      .bind(ahead ? row.committed_week : calendar, row.id, now),
  ];
}

/** What CheckFocusStep adds to a completion (focus-check.ts). */
export interface Settlement {
  /** How long the related session really was, in whole minutes; at most what it counted. */
  recordedSeconds?: number | undefined;
}
/**
 * Save the session on its own day. An advancing repeat settles one queue day for the whole subtree: the selected
 * day if it has any open row, else the session day. A later timer belongs to another occurrence. A final completion
 * closes both days. The record follows savedSeconds in focus-ask.ts.
 */
function settleFocus(
  db: D1Database,
  id: string,
  day: string,
  now: number,
  { recordedSeconds, closes }: Settlement & { closes: boolean },
): D1PreparedStatement[] {
  const lastDay = closes ? '9999-12-31' : day;
  return [
    db
      .prepare(
        `${subtree} INSERT INTO focus_entries(id,task_id,day,seconds,clock_seconds,started_at,source,area,created_at,updated_at)
        SELECT ?,task_id,day,seconds,counted,started_at,'timer',area,?,? FROM (
          SELECT *,MIN(counted,COALESCE(?,CASE WHEN counted>=ask_after_seconds THEN suggested_seconds END,counted)) AS seconds
          FROM (SELECT task_id,day,started_at,area,ask_after_seconds,suggested_seconds,
            CAST(MIN(saved_seconds+CASE WHEN state='running' THEN MAX(0,CAST((?-segment_start)/1000 AS INTEGER)) ELSE 0 END,
              COALESCE(target_seconds,${String(COUNT_UP_SECONDS)}))/60 AS INTEGER)*60 AS counted
            FROM ${relatedTimer})) WHERE seconds>=60`,
      )
      .bind(id, crypto.randomUUID(), now, now, recordedSeconds ?? null, now, lastDay),
    db
      .prepare(
        `${subtree} UPDATE day_steps SET done_at=?,updated_at=? WHERE task_id IN (SELECT id FROM descendants)
        AND done_at IS NULL AND deleted_at IS NULL AND day IN (
          SELECT ? UNION ALL SELECT day FROM ${relatedTimer}
          AND (? OR NOT EXISTS (
            SELECT 1 FROM day_steps WHERE day=? AND task_id IN (SELECT id FROM descendants)
            AND done_at IS NULL AND deleted_at IS NULL
          ))
        )`,
      )
      .bind(id, now, now, day, lastDay, Number(closes), day),
    db
      .prepare(
        `${subtree} UPDATE focus_timer SET state='idle',task_id='',day='',area='',target_seconds=NULL,started_at=NULL,
        segment_start=NULL,saved_seconds=0,paused_at=NULL,ask_after_seconds=NULL,suggested_seconds=NULL,off_computer=0,
        revision=revision+1,updated_at=? WHERE id='timer' AND state<>'idle' AND day<=?
        AND task_id IN (SELECT id FROM descendants)`,
      )
      .bind(id, now, lastDay),
  ];
}

/** Fills the first matching calendar date when a caller sets recurrence without a due_date. */
function autoFillRecurrenceDate(
  target: { recurrence: string; due_date: string },
  today: string,
  zone: string,
  now: number,
): void {
  if (!target.recurrence || target.due_date) return;
  try {
    const preview = previewDate(target.recurrence, today, zone, now);
    if (preview.recurrence && preview.dueDate) target.due_date = preview.dueDate;
  } catch {
    // Leave due_date empty so validateTask reports the exact recurrence error.
  }
}

export async function createTask(db: D1Database, input: CreateTaskRequest, now: number, zone: string) {
  const hash = await fingerprint('createTask', input);
  const previous = await replay(db, input.requestId, hash);
  if (previous !== null) return result(previous);
  if (!input.task) invalid();
  if (input.task.dependencies.length) invalid('Dependencies are added by UpdateTask');
  const today = localDate(now, zone);
  const id = input.taskId ? checkedId(input.taskId) : crypto.randomUUID();
  const given = taskValues(input.task);
  autoFillRecurrenceDate(given, today, zone, now);
  // Only a commitment's week depends on the moved reset.
  const moved = given.stage === 'committed' ? await readMovedReset(db) : '';
  const row: TaskRow = {
    ...plannedRow(
      { ...unplanned, moved_reset: moved },
      { ...given, moved_reset: moved },
      today,
      given.stage !== 'none',
    ),
    id,
    revision: 1,
    created_at: now,
    updated_at: now,
    deleted_at: null,
    completed: 0,
    completed_at: null,
  };
  if (row.parent_id && !input.task.projectId) {
    const parent = await getTask(db, row.parent_id);
    row.project_id = parent.project_id;
    if (!row.section_id) row.section_id = parent.section_id;
  }
  row.recurrence = clampMonthEnd(row.recurrence, row.due_date);
  await validateTask(db, row);
  const columns = ['id', ...storedColumns, 'created_at', 'updated_at'];
  const append = input.task.sortOrder === undefined;
  const values = columns.flatMap((column) =>
    column === 'sort_order' && append ? siblingList(row) : [row[column as keyof TaskRow]],
  );
  const placeholders = columns.map((column) => (column === 'sort_order' && append ? LAST_PLACE : '?'));
  const write = db.prepare(`INSERT INTO tasks(${columns.join(',')}) VALUES(${placeholders.join(',')})`).bind(...values);
  const writes = [write, ...recordCommitment(db, row, today, now, true)];
  // Append and freeze its actual position in the same transaction, including concurrent creates.
  if (append) writes.push(settleReceipt(db, id, input.requestId));
  const response = await commitChecked(
    db,
    {
      requestId: input.requestId,
      hash,
      table: 'tasks',
      id,
      revision: null,
      response: serialize(row, today),
      now,
    },
    writes,
    row.key_result_id ? [selectableKeyResult(row.key_result_id)] : [],
  );
  return append ? storedResult(db, input.requestId, hash) : result(response);
}
/**
 * The stored row with the masked fields written over it. A new parent brings its project (and section) unless the
 * mask sets them; a new project clears the section and parent the mask leaves alone.
 */
async function maskedUpdate(db: D1Database, old: TaskRow, task: Task, paths: readonly string[]): Promise<TaskRow> {
  const values = taskValues(task);
  const updated = { ...old };
  for (const field of paths) {
    if (field === 'dependencies') continue;
    if (!(taskColumns as readonly string[]).includes(field)) invalid('Unsupported update field');
    const column = field as (typeof taskColumns)[number];
    Object.assign(updated, { [column]: values[column] });
  }
  if (updated.parent_id !== old.parent_id && updated.parent_id && !paths.includes('project_id')) {
    const parent = await getTask(db, updated.parent_id);
    updated.project_id = parent.project_id;
    if (!paths.includes('section_id')) updated.section_id = parent.section_id;
  }
  if (updated.project_id !== old.project_id) {
    if (!paths.includes('section_id') && !updated.parent_id) updated.section_id = '';
    if (!paths.includes('parent_id')) updated.parent_id = '';
  }
  return updated;
}

/**
 * The date a repeating task's interval counts from after an update (recurrenceAnchor). A new rule starts afresh; the
 * same rule with another end, such as the count that Undo of a completion gives back, does not.
 */
function keptAnchor(old: TaskRow, row: TaskRow): string {
  if (withoutRepeatEnd(row.recurrence) !== withoutRepeatEnd(old.recurrence)) return '';
  if (row.due_date === old.due_date) return old.recurrence_anchor ?? '';
  return recurrenceAnchor(row.recurrence, old.recurrence_anchor || old.due_date, row.due_date);
}

/**
 * A completion's receipt names its root and result etag. Only that exact write can be withdrawn, even if
 * two actions share a millisecond. A descendant's occurrence carries the same request ID as its parent.
 */
async function withdrawal(db: D1Database, old: TaskRow, requestId: string, dueDate?: string) {
  const recorded = await storage(() =>
    db
      .prepare(
        `SELECT h.due_date, h.recurrence, (SELECT completed_at FROM completions WHERE task_id=h.task_id AND sequence<h.sequence
          ORDER BY sequence DESC LIMIT 1) AS earlier
       FROM completions h JOIN requests r ON r.id=?
       WHERE h.id=r.id || ':' || ? AND h.task_id=? AND h.imported=0 AND h.completed_at=?
       AND json_extract(r.response,'$.name')=? AND json_extract(r.response,'$.etag')=?`,
      )
      .bind(requestId, old.id, old.id, old.completed_at, `tasks/${old.id}`, String(old.revision))
      .first<{ due_date: string; recurrence: string; earlier: number | null }>(),
  );
  if (!recorded || (dueDate !== undefined && recorded.due_date !== dueDate))
    precondition('The completion no longer matches this task');
  // The half-open range covers precisely this UUID and its colon, using the unique index on id.
  return {
    earlier: recorded.earlier,
    recurrence: recorded.recurrence,
    remaining: (old.completed_count ?? 1) - 1,
    remove: db
      .prepare('DELETE FROM completions WHERE id>=? AND id<? AND imported=0 AND completed_at=?')
      .bind(`${requestId}:`, `${requestId};`, old.completed_at),
  };
}

/** The fields the clients' Undo of a recurring completion writes back (tasks/parity/fixtures/undo-plan.json). */
const completionUndoPaths = ['due_date', 'due_datetime', 'due_timezone', 'deadline', 'lead_days'];
/**
 * What a recurring completion changed besides the task's dates, given back by its Undo: the subtasks and Steps it
 * reopened are complete again, at the time they were, and the Focus queue rows it settled are open. An update is that
 * Undo when nothing wrote the task since the completion (whose time both columns still hold), it writes exactly the
 * Undo's fields, and it brings back the date that the completion recorded.
 */
function undoOccurrence(db: D1Database, old: TaskRow, row: TaskRow, paths: readonly string[], now: number) {
  const at = old.completed_at;
  if (old.completed || at === null || old.updated_at !== at) return [];
  if (paths.length !== completionUndoPaths.length || !completionUndoPaths.every((path) => paths.includes(path)))
    return [];
  const recorded = `EXISTS(SELECT 1 FROM completions WHERE task_id=? AND completed_at=? AND due_date=?)`;
  const occurrence = [old.id, at, row.due_date];
  return [
    db
      .prepare(
        `${subtree} UPDATE day_steps SET done_at=NULL,updated_at=? WHERE deleted_at IS NULL AND done_at=?
        AND task_id IN (SELECT id FROM descendants) AND ${recorded}`,
      )
      .bind(old.id, now, at, ...occurrence),
    db
      .prepare(
        `${subtree} UPDATE tasks SET completed=1,completed_at=COALESCE((SELECT h.completed_at FROM completions h
          WHERE h.task_id=tasks.id ORDER BY h.sequence DESC LIMIT 1),updated_at),revision=revision+1,updated_at=?
        WHERE id IN (SELECT id FROM descendants) AND id<>? AND completed=0 AND updated_at=? AND ${recorded}`,
      )
      .bind(old.id, now, old.id, at, ...occurrence),
  ];
}

async function applyUndoWithdrawal(
  db: D1Database,
  old: TaskRow,
  row: TaskRow,
  undo: D1PreparedStatement[],
  undoCompletionId: string | undefined,
): Promise<void> {
  if (undoCompletionId === undefined) return;
  if (!undo.length) precondition('Only the dates of a recurring completion can be restored');
  const withdrawn = await withdrawal(db, old, undoCompletionId, row.due_date);
  row.completed_at = withdrawn.earlier;
  row.completed_count = withdrawn.remaining;
  if (withdrawn.recurrence) row.recurrence = withdrawn.recurrence;
  undo.push(withdrawn.remove);
}

export async function updateTask(db: D1Database, input: UpdateTaskRequest, now: number, zone: string) {
  const hash = await fingerprint('updateTask', input);
  const previous = await replay(db, input.requestId, hash);
  if (previous !== null) return result(previous);
  if (!input.task) invalid();
  const today = localDate(now, zone);
  const id = resourceId(input.task.name, 'tasks');
  const old = await getTask(db, id);
  checkEtag(old, input.etag);
  if (!input.updateMask?.paths.length) invalid('An explicit update_mask is required');
  const requested = updatePaths(input.updateMask);
  const paths: readonly string[] = requested === '*' ? taskColumns : requested;
  const updated = await maskedUpdate(db, old, input.task, paths);
  if (paths.includes('recurrence')) autoFillRecurrenceDate(updated, today, zone, now);
  const row = {
    ...plannedRow(old, updated, today, paths.includes('stage')),
    revision: old.revision + 1,
    updated_at: now,
  };
  // A moved date leaves the rule's text, so its Undo has nothing else to give back; completeTask clamps it if need be.
  if (row.recurrence !== old.recurrence) row.recurrence = clampMonthEnd(row.recurrence, row.due_date);
  if (row.kind === 'step' && old.kind !== 'step' && !paths.includes('key_result_id')) row.key_result_id = '';
  await validateTask(db, row, old);
  row.project_archived = 0;
  const place = paths.includes('sort_order') ? null : unnamedPlace(old, row);
  const undo = undoOccurrence(db, old, row, paths, now);
  await applyUndoWithdrawal(db, old, row, undo, input.undoCompletionId);
  const writes = [
    db
      .prepare(
        `UPDATE tasks SET ${storedColumns.map((c) => `${c}=${c === 'sort_order' && place ? place.sql : '?'}`).join(',')},
        recurrence_anchor=?,left_place=?,completed_at=?,revision=revision+1,updated_at=? WHERE id=?`,
      )
      .bind(
        ...storedColumns.flatMap((c) => (c === 'sort_order' && place ? place.values : [row[c]])),
        keptAnchor(old, row),
        leftPlace(old, row),
        row.completed_at,
        now,
        id,
      ),
    ...recordCommitment(db, row, today, now, paths.includes('stage')),
    ...undo,
  ];
  if (row.project_id !== old.project_id) {
    writes.push(...(await moveTaskDescendants(db, id, row.project_id, now)));
  }
  const checks: Check[] =
    row.key_result_id && row.key_result_id !== old.key_result_id ? [selectableKeyResult(row.key_result_id)] : [];
  if (paths.includes('dependencies')) {
    const change = await dependencyUpdate(
      db,
      old,
      input.task.dependencies.map((dependency) => dependency.prerequisiteId),
      now,
    );
    writes.push(...change.writes);
    checks.push(...change.checks);
    row.dependencies = change.dependencies;
  }
  const settled = Boolean(place) || undo.length > 0;
  if (settled) writes.push(settleReceipt(db, id, input.requestId));
  const response = await commitChecked(
    db,
    {
      requestId: input.requestId,
      hash,
      table: 'tasks',
      id,
      revision: old.revision,
      response: serialize(row, today),
      now,
    },
    writes,
    checks,
  );
  return settled ? storedResult(db, input.requestId, hash) : result(response);
}
export async function deleteTask(db: D1Database, input: DeleteTaskRequest, now: number) {
  const hash = await fingerprint('deleteTask', input);
  const previous = await replay(db, input.requestId, hash);
  if (previous !== null) return create(EmptySchema);
  const id = resourceId(input.name, 'tasks');
  const old = await getTask(db, id);
  checkEtag(old, input.etag);
  await commit(
    db,
    {
      requestId: input.requestId,
      hash,
      table: 'tasks',
      id,
      revision: old.revision,
      response: '{}',
      now,
    },
    [
      // First, while the subtree is still live: its queue rows leave every day, so they never fill a day's cap.
      db
        .prepare(
          `${subtree} UPDATE day_steps SET deleted_at=?,updated_at=? WHERE task_id IN (SELECT id FROM descendants) AND deleted_at IS NULL`,
        )
        .bind(id, now, now),
      // So are the dependencies the subtree's tasks have or are waited for by.
      db
        .prepare(
          `${subtree} UPDATE task_dependencies SET deleted_at=?,updated_at=? WHERE task_id IN (SELECT id FROM descendants)
          AND deleted_at IS NULL`,
        )
        .bind(id, now, now),
      db
        .prepare(
          `${subtree} UPDATE task_dependencies SET deleted_at=?,updated_at=? WHERE prerequisite_id IN
          (SELECT id FROM descendants) AND deleted_at IS NULL`,
        )
        .bind(id, now, now),
      db
        .prepare(
          `${subtree} UPDATE tasks SET deleted_at=?,updated_at=?,revision=revision+1 WHERE id IN (SELECT id FROM descendants)`,
        )
        .bind(id, now, now),
    ],
  );
  return create(EmptySchema);
}
/**
 * Restores a deleted task with what its delete removed: DeleteTask stamps the subtree, its Focus queue rows and
 * dependencies with one deletion time, so exactly those come back; anything deleted at another time stays deleted.
 * The reference triggers refuse a task whose project, section, parent or labels no longer exist, so the subtree is
 * restored one level per statement, parents first. A replay answers the task as it is now.
 */
export async function undeleteTask(db: D1Database, input: UndeleteTaskRequest, now: number, zone: string) {
  const hash = await fingerprint('undeleteTask', input);
  const id = resourceId(input.name, 'tasks');
  const previous = await replay(db, input.requestId, hash);
  if (previous === null) {
    const old = await storage(() =>
      db
        .prepare('SELECT revision,deleted_at FROM tasks WHERE id=?')
        .bind(checkedId(id))
        .first<{ revision: number; deleted_at: number | null }>(),
    );
    if (!old) missing();
    const deletedAt = old.deleted_at;
    if (deletedAt === null) precondition('Task is not deleted');
    const gone = await storage(() =>
      db
        .prepare(
          `WITH RECURSIVE gone(id,depth) AS (SELECT id,0 FROM tasks WHERE id=? AND deleted_at=? UNION ALL
          SELECT t.id,g.depth+1 FROM tasks t JOIN gone g ON t.parent_id=g.id WHERE t.deleted_at=? AND g.depth<32)
          SELECT id,depth FROM gone`,
        )
        .bind(id, deletedAt, deletedAt)
        .all<{ id: string; depth: number }>(),
    );
    const levels: string[][] = [];
    for (const row of gone.results) (levels[row.depth] ??= []).push(row.id);
    const ids = JSON.stringify(gone.results.map((row) => row.id));
    // An edge returns only when both of its tasks are live again, never to a task completed since (a completed task
    // waits for nothing), and never to close a cycle.
    const restored = await restorableDependencies(
      db,
      db
        .prepare(
          `SELECT d.task_id,d.prerequisite_id,p.title,${prerequisiteDone} AS done FROM task_dependencies d
          JOIN tasks t ON t.id=d.task_id JOIN tasks p ON p.id=d.prerequisite_id WHERE d.deleted_at=?
          AND (d.task_id IN (SELECT value FROM json_each(?)) OR d.prerequisite_id IN (SELECT value FROM json_each(?)))
          AND (t.deleted_at IS NULL OR t.id IN (SELECT value FROM json_each(?))) AND t.completed=0
          AND (p.deleted_at IS NULL OR p.id IN (SELECT value FROM json_each(?))) ORDER BY d.created_at,d.rowid`,
        )
        .bind(deletedAt, ids, ids, ids, ids),
    );
    await commit(
      db,
      {
        requestId: input.requestId,
        hash,
        table: 'tasks',
        id,
        revision: old.revision,
        deleted: true,
        response: '{}',
        now,
      },
      [
        ...levels.map((level) =>
          db
            .prepare(
              'UPDATE tasks SET deleted_at=NULL,revision=revision+1,updated_at=? WHERE deleted_at=? AND id IN (SELECT value FROM json_each(?))',
            )
            .bind(now, deletedAt, JSON.stringify(level)),
        ),
        db
          .prepare(
            'UPDATE day_steps SET deleted_at=NULL,updated_at=? WHERE deleted_at=? AND task_id IN (SELECT value FROM json_each(?))',
          )
          .bind(now, deletedAt, ids),
        ...(restored.length ? [restoreDependencies(db, restored, deletedAt, now)] : []),
      ],
    );
  }
  return taskMessage(await getTask(db, id), localDate(now, zone));
}
export async function completeTask(
  db: D1Database,
  input: CompleteTaskRequest,
  now: number,
  zone: string,
  settlement: Settlement = {},
) {
  const hash = await fingerprint('completeTask', input);
  const previous = await replay(db, input.requestId, hash);
  if (previous !== null) return result(previous);
  const id = resourceId(input.name, 'tasks');
  const today = localDate(now, zone);
  const focusDay = input.focusDay ? checkedDay(input.focusDay, 'focus_day') : today;
  const old = await getTask(db, id);
  checkEtag(old, input.etag);
  if (old.completed) precondition('Task is already complete');
  let row: TaskRow = {
    ...old,
    completed: 1,
    completed_at: now,
    completed_count: (old.completed_count ?? 0) + 1,
    completed_child_count: old.child_count ?? 0,
    revision: old.revision + 1,
    updated_at: now,
  };
  let writes: D1PreparedStatement[];
  let nextDates: TaskDate | null = null;
  if (old.recurrence) {
    // An imported month-end rule heals here, so this and every later occurrence keep the month's last day.
    const recurrence = clampMonthEnd(old.recurrence, old.due_date);
    const dates = {
      dueDate: old.due_date,
      dueDatetime: old.due_datetime,
      dueTimezone: old.due_timezone,
      recurrence,
    };
    try {
      nextDates = advanceOccurrence(dates, now, zone, old.recurrence_anchor || old.due_date);
    } catch {
      precondition('Recurring date needs an explicit supported rule or a valid next time');
    }
    row.recurrence = recurrence;
  }
  if (nextDates !== null) {
    row = {
      ...row,
      completed: 0,
      recurrence: nextDates.recurrence,
      due_date: nextDates.dueDate,
      due_datetime: nextDates.dueDatetime,
      deadline: old.deadline && addDays(old.deadline, daysBetween(old.due_date, nextDates.dueDate)),
      completed_child_count: 0,
    };
    // One occurrence is recorded with its pre-completion rule so Undo restores prior COUNT; children reopen.
    writes = [
      db
        .prepare(
          `INSERT INTO completions(id,task_id,title,completed_at,due_date,project_id,task_created_at,recurrence) SELECT ? || ':' || id,id,title,?,due_date,project_id,created_at,recurrence FROM tasks WHERE id=?`,
        )
        .bind(input.requestId, now, id),
      db
        .prepare(
          `${subtree} UPDATE tasks SET completed=0,completed_at=NULL,revision=revision+1,updated_at=? WHERE id IN (SELECT id FROM descendants) AND id<>? AND completed=1`,
        )
        .bind(id, now, id),
    ];
  } else {
    // Non-recurring task, or final occurrence of a COUNT/UNTIL series: complete permanently along with open children.
    writes = [
      db
        .prepare(
          `${subtree} INSERT INTO completions(id,task_id,title,completed_at,due_date,project_id,task_created_at,recurrence) SELECT ? || ':' || id,id,title,?,due_date,project_id,created_at,recurrence FROM tasks WHERE id IN (SELECT id FROM descendants) AND completed=0`,
        )
        .bind(id, input.requestId, now),
      db
        .prepare(
          `${subtree} UPDATE tasks SET completed=1,completed_at=?,revision=revision+1,updated_at=? WHERE id IN (SELECT id FROM descendants) AND id<>? AND completed=0`,
        )
        .bind(id, now, now, id),
      // The completed tasks wait for nothing any more; an ongoing recurring one keeps its dependencies.
      db
        .prepare(
          `${subtree} UPDATE task_dependencies SET deleted_at=?,updated_at=? WHERE task_id IN (SELECT id FROM descendants)
          AND deleted_at IS NULL`,
        )
        .bind(id, now, now),
    ];
    row.dependencies = '[]';
  }
  writes.push(
    db
      .prepare(
        `UPDATE tasks SET completed=?,completed_at=?,due_date=?,due_datetime=?,deadline=?,recurrence=?,recurrence_anchor='',
        revision=revision+1,updated_at=? WHERE id=?`,
      )
      .bind(row.completed, now, row.due_date, row.due_datetime, row.deadline, row.recurrence, now, id),
    ...settleFocus(db, id, focusDay, now, { ...settlement, closes: nextDates === null }),
  );
  return result(
    await commit(
      db,
      {
        requestId: input.requestId,
        hash,
        table: 'tasks',
        id,
        revision: old.revision,
        response: serialize(row, today),
        now,
      },
      writes,
    ),
  );
}
export async function reopenTask(db: D1Database, input: ReopenTaskRequest, now: number, zone: string) {
  const hash = await fingerprint('reopenTask', input);
  const previous = await replay(db, input.requestId, hash);
  if (previous !== null) return result(previous);
  const today = localDate(now, zone);
  const id = resourceId(input.name, 'tasks');
  const old = await getTask(db, id);
  checkEtag(old, input.etag);
  if (!old.completed) precondition('Task is already active');
  const undo = input.undoCompletionId;
  const withdrawn = undo === undefined ? null : await withdrawal(db, old, undo);
  const row = {
    ...old,
    completed: 0,
    completed_at: null,
    ...(withdrawn === null ? {} : { completed_count: withdrawn.remaining }),
    ...(withdrawn?.recurrence ? { recurrence: withdrawn.recurrence } : {}),
    revision: old.revision + 1,
    updated_at: now,
  };
  const ancestors = `WITH RECURSIVE ancestors(id,depth) AS (SELECT parent_id,1 FROM tasks WHERE id=? AND parent_id<>'' UNION ALL SELECT t.parent_id,a.depth+1 FROM tasks t JOIN ancestors a ON t.id=a.id WHERE t.parent_id<>'' AND a.depth<32)`;
  // The descendants this task's completion closed with it carry its completion time; they reopen with it, so
  // reopening undoes the completion. A descendant completed at another time stays complete.
  const sameRequest =
    undo === undefined
      ? ''
      : " AND EXISTS(SELECT 1 FROM completions c WHERE c.id=? || ':' || tasks.id AND c.imported=0)";
  const closedWith = `id IN (SELECT id FROM descendants) AND id<>? AND completed=1 AND completed_at=?${sameRequest}`;
  const members = [id, old.completed_at, ...(undo === undefined ? [] : [undo])];
  // So do the dependencies that completion removed from them, on prerequisites still live (task-lifecycle-v2).
  const restored =
    old.completed_at === null
      ? []
      : await restorableDependencies(
          db,
          db
            .prepare(
              `${subtree} SELECT d.task_id,d.prerequisite_id,p.title,${prerequisiteDone} AS done FROM task_dependencies d
              JOIN tasks p ON p.id=d.prerequisite_id WHERE d.deleted_at=? AND p.deleted_at IS NULL
              AND d.task_id IN (SELECT id FROM tasks WHERE id=? OR (${closedWith})) ORDER BY d.created_at,d.rowid`,
            )
            .bind(id, old.completed_at, id, ...members),
        );
  row.dependencies = JSON.stringify(
    restored
      .filter((edge) => edge.task === id)
      .map((edge) => ({ prerequisite_id: edge.prerequisite, title: edge.title, done: edge.done })),
  );
  const writes = [
    db
      .prepare(
        `${subtree} UPDATE day_steps SET done_at=NULL,updated_at=? WHERE deleted_at IS NULL AND done_at=?
        AND task_id IN (SELECT id FROM tasks WHERE ${closedWith})`,
      )
      .bind(id, now, old.completed_at, ...members),
    ...(restored.length && old.completed_at !== null ? [restoreDependencies(db, restored, old.completed_at, now)] : []),
    db
      .prepare(
        `${subtree} UPDATE tasks SET completed=0,completed_at=NULL,revision=revision+1,updated_at=? WHERE ${closedWith}`,
      )
      .bind(id, now, ...members),
    // Queue rows this task's or an ancestor's completion marked done are open again; it reads completed_at first.
    db
      .prepare(
        `${ancestors} UPDATE day_steps SET done_at=NULL,updated_at=? WHERE deleted_at IS NULL
        AND done_at=(SELECT completed_at FROM tasks WHERE id=day_steps.task_id AND completed=1)
        AND (task_id=? OR task_id IN (SELECT id FROM ancestors))`,
      )
      .bind(id, now, id),
    db
      .prepare(
        'UPDATE tasks SET completed=0,completed_at=NULL,recurrence=?,revision=revision+1,updated_at=? WHERE id=?',
      )
      .bind(row.recurrence, now, id),
    // A reopened child is active again, so its completed ancestors reopen with it.
    db
      .prepare(
        `${ancestors} UPDATE tasks SET completed=0,completed_at=NULL,revision=revision+1,updated_at=? WHERE id IN (SELECT id FROM ancestors) AND completed=1 AND deleted_at IS NULL`,
      )
      .bind(id, now),
  ];
  if (withdrawn !== null) writes.push(withdrawn.remove, settleReceipt(db, id, input.requestId));
  const response = await commit(
    db,
    {
      requestId: input.requestId,
      hash,
      table: 'tasks',
      id,
      revision: old.revision,
      response: serialize(row, today),
      now,
    },
    writes,
  );
  return withdrawn === null ? result(response) : storedResult(db, input.requestId, hash);
}
