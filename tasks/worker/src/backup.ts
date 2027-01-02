/** The daily D1 backup and automatic restore into a newly migrated Tasks database (../../docs/backup.md). */
import type { D1BackupConfig, D1RestoreConfig, D1Table } from '@ziyixi/backup-kit';
import { step } from '@ziyixi/tracing';
import { ScheduledJob } from '@ziyixi/worker-jobs';
import { JOBS } from './schedule.ts';

export const BACKUP_FORMAT = 'tasks-d1-backup-v1';
/**
 * Every column in restore order. The final step rebuilds task_labels from tasks.label_ids and advances the change
 * feed beyond the last cursor saved by the backup.
 */
// prettier-ignore
export const BACKUP_TABLES: readonly D1Table[] = [
  {
    name: 'projects',
    columns: [
      'id', 'title', 'parent_id', 'color', 'favorite', 'archived', 'inbox', 'sort_order', 'revision', 'created_at',
      'updated_at', 'deleted_at',
    ],
    key: ['id'],
  },
  {
    name: 'sections',
    columns: ['id', 'title', 'project_id', 'archived', 'sort_order', 'revision', 'created_at', 'updated_at', 'deleted_at'],
    key: ['id'],
  },
  {
    name: 'labels',
    columns: ['id', 'title', 'color', 'favorite', 'sort_order', 'revision', 'created_at', 'updated_at', 'deleted_at'],
    key: ['id'],
  },
  {
    name: 'filters',
    columns: [
      'id', 'title', 'query', 'favorite', 'sort_order', 'revision', 'created_at', 'updated_at', 'deleted_at', 'color',
    ],
    key: ['id'],
  },
  {
    name: 'objectives',
    columns: ['id', 'title', 'description', 'year', 'source_url', 'sort_order', 'archived', 'revision', 'created_at', 'updated_at', 'deleted_at'],
    key: ['id'],
  },
  {
    name: 'key_results',
    columns: ['id', 'objective_id', 'title', 'floor_text', 'target_text', 'notes', 'kind', 'completed', 'milestones',
      'focus_start_month', 'focus_end_month', 'focus_text', 'source_url', 'sort_order', 'archived', 'revision', 'created_at', 'updated_at', 'deleted_at'],
    key: ['id'],
  },
  {
    name: 'goal_progress',
    columns: ['id', 'key_result_id', 'note', 'evidence_url', 'revision', 'created_at', 'updated_at', 'deleted_at'],
    key: ['id'],
  },
  {
    name: 'tasks',
    columns: [
      'id', 'title', 'description', 'project_id', 'section_id', 'parent_id', 'label_ids', 'priority', 'sort_order',
      'due_date', 'due_datetime', 'due_timezone', 'deadline', 'duration_minutes', 'recurrence', 'completed',
      'completed_at', 'project_archived', 'completed_base_count', 'revision', 'created_at', 'updated_at', 'deleted_at',
      'kind', 'effort', 'stage', 'committed_week', 'area', 'lead_days', 'planning_flags', 'key_result_id',
      'recurrence_anchor', 'left_place',
    ],
    key: ['id'],
  },
  {
    name: 'completions',
    columns: [
      'sequence', 'id', 'task_id', 'title', 'completed_at', 'due_date', 'project_id', 'task_created_at', 'imported',
      'recurrence',
    ],
    key: ['sequence'],
  },
  {
    name: 'requests',
    columns: ['id', 'fingerprint', 'response', 'created_at', 'revision_guard'],
    key: ['id'],
  },
  {
    name: 'day_steps',
    columns: ['day', 'task_id', 'position', 'done_at', 'created_at', 'updated_at', 'deleted_at'],
    key: ['day', 'task_id'],
  },
  {
    name: 'focus_entries',
    columns: [
      'id', 'task_id', 'day', 'seconds', 'started_at', 'source', 'area', 'revision', 'created_at', 'updated_at',
      'deleted_at', 'clock_seconds',
    ],
    key: ['id'],
  },
  {
    name: 'focus_timer',
    columns: [
      'id', 'state', 'task_id', 'day', 'area', 'target_seconds', 'started_at', 'segment_start', 'saved_seconds',
      'finished_task_id', 'finished_seconds', 'revision', 'created_at', 'updated_at', 'deleted_at', 'paused_at',
      'ask_after_seconds', 'suggested_seconds', 'off_computer',
    ],
    key: ['id'],
  },
  {
    name: 'task_dependencies',
    columns: ['task_id', 'prerequisite_id', 'baseline_count', 'created_at', 'updated_at', 'deleted_at'],
    key: ['task_id', 'prerequisite_id'],
  },
  {
    name: 'weekly_bets',
    columns: ['week_start', 'area', 'text', 'revision', 'created_at', 'updated_at', 'key_result_id'],
    key: ['week_start', 'area'],
  },
  {
    name: 'plan_board',
    columns: ['id', 'lanes', 'revision', 'created_at', 'updated_at'],
    key: ['id'],
  },
  {
    name: 'mail_settings',
    columns: ['id', 'categories', 'next_category_id', 'revision', 'created_at', 'updated_at'],
    key: ['id'],
  },
  {
    name: 'gtd_days',
    columns: [
      'day', 'scope', 'open', 'age_0_7', 'age_8_14', 'age_15_30', 'age_31_plus', 'oldest_days', 'overdue', 'undated',
      'created_7d', 'completed_7d', 'closed_1d', 'mail_open', 'complete', 'computed_at',
    ],
    key: ['day', 'scope'],
  },
  {
    name: 'gtd_week_commitments',
    columns: ['week_start', 'task_id', 'created_at'],
    key: ['week_start', 'task_id'],
  },
  {
    name: 'gtd_reporting',
    columns: ['id', 'started_at'],
    key: ['id'],
  },
  {
    name: 'weekly_reviews',
    columns: ['week', 'state', 'task_id', 'created_at', 'completed_at'],
    key: ['week'],
  },
  {
    name: 'task_inbox_routes',
    columns: ['source', 'project_id', 'updated_at'],
    key: ['source'],
  },
  {
    name: 'task_inbox_days',
    columns: ['source', 'day', 'requests'],
    key: ['source', 'day'],
  },
  {
    name: 'reminder_settings',
    columns: ['id', 'timed', 'timed_lead_minutes', 'daily_summary', 'summary_hour'],
    key: ['id'],
  },
  {
    name: 'commitment_reset',
    columns: ['id', 'held_week', 'reset_on', 'next_week', 'revision', 'created_at', 'updated_at'],
    key: ['id'],
  },
];
/** The newest entry of the change feed: the restore tool warns when it moved while the job ran. */
async function changeSequence(db: D1Database): Promise<number> {
  return (await db.prepare('SELECT max(sequence) AS n FROM changes').first<number>('n')) ?? 0;
}

/**
 * Rows are never hard-deleted, so a table is read by rowid up to its newest row when the job
 * planned. Six weeks of daily backups stay.
 */
export const TASKS_BACKUP: D1BackupConfig = {
  format: BACKUP_FORMAT,
  section: 'tasks',
  clock: (kv) => new ScheduledJob(JOBS['tasks-backup'], kv),
  tables: BACKUP_TABLES,
  order: 'rowid',
  keep: 42,
  changes: { field: 'change_sequence', read: changeSequence },
  around: (name, job, run) => step(`backup.${name}`, [`tasks-${job}`], run),
};

/** What the lost database may have added to the change feed after the backup, and far more. */
const CHANGES_AHEAD = 1_000_000;
/** A row one of a live row's references names, when that is there and live. */
const live = (table: string, id: string, also = '') =>
  `EXISTS (SELECT 1 FROM ${table} AS other WHERE other.id = ${id} AND other.deleted_at IS NULL ${also})`;

/**
 * Edits go on while a backup runs, so a live row can name one that is newer than the backup or was deleted meanwhile.
 * Tasks' own triggers refuse every later edit of such a row, and no view shows it. A task without its project goes to the
 * Inbox, a step without its parent becomes a task, and other references go.
 */
const REPAIRS: readonly string[] = [
  `UPDATE projects SET parent_id = '' WHERE deleted_at IS NULL AND parent_id <> ''
   AND NOT ${live('projects', 'projects.parent_id')}`,
  `UPDATE tasks SET project_id = '', section_id = '', project_archived = 0 WHERE deleted_at IS NULL AND project_id <> ''
   AND NOT ${live('projects', 'tasks.project_id')}`,
  `UPDATE tasks SET section_id = '' WHERE deleted_at IS NULL AND section_id <> ''
   AND NOT ${live('sections', 'tasks.section_id', 'AND other.project_id = tasks.project_id')}`,
  `UPDATE tasks SET parent_id = '', kind = 'task' WHERE deleted_at IS NULL AND parent_id <> ''
   AND NOT ${live('tasks', 'tasks.parent_id', 'AND other.project_id = tasks.project_id')}`,
  `UPDATE tasks SET key_result_id = '' WHERE deleted_at IS NULL AND key_result_id <> ''
   AND NOT ${live('key_results', 'tasks.key_result_id')}`,
  `UPDATE tasks SET label_ids = (SELECT json_group_array(value) FROM json_each(tasks.label_ids)
     WHERE ${live('labels', 'value')})
   WHERE deleted_at IS NULL AND EXISTS (SELECT 1 FROM json_each(tasks.label_ids) WHERE NOT ${live('labels', 'value')})`,
];

/** Untouched since its migration made it. */
const SEED = 'revision = 1 AND created_at = 0 AND updated_at = 0';
export const TASKS_RESTORE: D1RestoreConfig = {
  seeds: { focus_timer: SEED, plan_board: SEED, mail_settings: SEED, gtd_reporting: "id = 'report'" },
  finish({ change_sequence: feed }) {
    const newest = (feed as { end?: unknown } | undefined)?.end ?? 0;
    if (
      typeof newest !== 'number' ||
      !Number.isSafeInteger(newest) ||
      newest < 0 ||
      newest > Number.MAX_SAFE_INTEGER - CHANGES_AHEAD
    )
      throw new Error('Invalid backup change sequence');
    return [
      ...REPAIRS,
      `INSERT INTO task_labels (task_id, label_id) SELECT tasks.id, value FROM tasks, json_each(tasks.label_ids)`,
      // The feed starts empty, past every cursor a reader still has from the lost database: a lower number would hide
      // changes from it. AUTOINCREMENT goes on from the highest number that was ever there.
      `INSERT INTO changes (sequence, resource, resource_id, deleted, changed_at)
       VALUES (${String(newest + CHANGES_AHEAD)}, 'tasks', '', 1, 0)`,
      `DELETE FROM changes`,
    ];
  },
};
