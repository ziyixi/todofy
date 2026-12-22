/**
 * The daily backup of Tasks (../../docs/backup.md): every table of the D1 database that a restore needs, into the private
 * bucket `tasks-backups` (binding BACKUPS). The job is the apps' shared one (@ziyixi/backup-kit `d1Backup`); this module
 * holds what is Tasks': the format, the tables, its declared job and how many it keeps. ../../tools/backup-restore.ts turns
 * the rows back into SQL.
 */
import { type BackupJob, d1Backup, type D1Table } from '@ziyixi/backup-kit';
import { step } from '@ziyixi/tracing';
import { ScheduledJob } from '@ziyixi/worker-jobs';
import { JOBS } from './schedule.ts';

export const BACKUP_FORMAT = 'tasks-d1-backup-v1';
/**
 * Every column of every table a restore needs, in restore order. task_labels is left out (its triggers rebuild it
 * from tasks.label_ids), and so is changes (inserts append it; a restore resets the readers' cursors).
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
      'deleted_at',
    ],
    key: ['id'],
  },
  {
    name: 'focus_timer',
    columns: [
      'id', 'state', 'task_id', 'day', 'area', 'target_seconds', 'started_at', 'segment_start', 'saved_seconds',
      'finished_task_id', 'finished_seconds', 'revision', 'created_at', 'updated_at', 'deleted_at', 'paused_at',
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
];
/** The newest entry of the change feed: the restore tool warns when it moved while the job ran. */
async function changeSequence(db: D1Database): Promise<number> {
  return (await db.prepare('SELECT max(sequence) AS n FROM changes').first<number>('n')) ?? 0;
}

/**
 * Rows are never hard-deleted, so a table is read by rowid up to its newest row when the job
 * planned. Six weeks of daily backups stay.
 */
export const tasksBackup = (db: D1Database): BackupJob =>
  d1Backup(db, {
    format: BACKUP_FORMAT,
    section: 'tasks',
    clock: (kv) => new ScheduledJob(JOBS['tasks-backup'], kv),
    tables: BACKUP_TABLES,
    order: 'rowid',
    keep: 42,
    changes: { field: 'change_sequence', read: changeSequence },
    around: (name, job, run) => step(`backup.${name}`, [`tasks-${job}`], run),
  });
