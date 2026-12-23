/**
 * The daily backup of the ledger's D1 into the private bucket `todofy-backups` (binding BACKUPS) and its second copy in
 * Dropbox: @ziyixi/backup-kit's host on the declared job `todofy-backup`, one step at a time in the core's alarm loop. This
 * module holds what is Todofy's: the tables, how long a backup holds the ledger still, and when the guard puts it off.
 *
 * TodofyCore is the only writer of the tables. While a job runs it takes no other step and refuses the owner's writes, so
 * the rows are all of one moment and the manifest names no change marks. tools/backup_restore.py reads a backup back.
 */
import { d1Backup, d1Gate, type D1BackupConfig, type BackupClock, type D1Table } from '@ziyixi/backup-kit';
import type { BackupReport } from '@ziyixi/backup-kit/host';
import { d1StoreHost } from '@ziyixi/backup-kit/d1-store';
import { step } from '@ziyixi/tracing';
import { ScheduledJob, type Job } from '@ziyixi/worker-jobs';
import type { OverviewDict } from '../core/owner-ui.ts';
import { LEDGER_RESTORE } from '../core/sql/restore.ts';
import { flag, type Env } from '../env.ts';
import { nowMs } from './util.ts';

/** Todofy's `[[jobs]]` (app.toml), which `python3 tools/service-catalog/catalog.py` writes here; docs/jobs.md. */
// prettier-ignore
export const JOBS = {
  // BEGIN service-catalog jobs
  'todofy-backup': { id: 'todofy-backup', schedule: '0 10 * * *', timeZone: 'Etc/UTC', catchUp: 'latest', timeoutMinutes: 30, giveUpHours: 24 },
  // END service-catalog jobs
} as const satisfies Readonly<Record<string, Job>>;

/**
 * Every table and column of migrations/, in restore order (tests/runtime/test_backup.py compares a restored database with
 * its source). Rows with whole mails in them are read a few at a time.
 */
// prettier-ignore
export const BACKUP_TABLES: readonly D1Table[] = [
  {
    name: 'mail_events',
    columns: [
      'source_id', 'event_id', 'payload_hash', 'payload', 'state', 'version', 'summary', 'summary_model', 'todo_body',
      'todoist_request_id', 'task_id', 'attempt_count', 'crashes', 'next_attempt_at', 'last_error_code', 'imported',
      'created_at', 'updated_at', 'canary_run_id',
    ],
    key: ['source_id', 'event_id'],
    pageRows: 50,
  },
  {
    name: 'event_transitions',
    columns: ['id', 'event_id', 'at', 'from_state', 'to_state', 'error_code', 'actor'],
    key: ['id'],
  },
  {
    name: 'mail_reminders',
    columns: [
      'day', 'state', 'task_id', 'subject', 'body', 'attention_count', 'attempts', 'next_attempt_at', 'last_error_code',
      'imported', 'created_at', 'updated_at', 'ops_count', 'ops_generated_at', 'project_id',
    ],
    key: ['day'],
  },
  {
    name: 'summaries',
    columns: [
      'event_id', 'created_at', 'subject', 'summary', 'model', 'task_id', 'imported', 'category_id', 'triaged_at', 'brief',
    ],
    key: ['event_id'],
  },
  {
    name: 'daily_reports',
    columns: [
      'kind', 'top_n', 'day', 'status', 'payload_json', 'model', 'task_count', 'window_start', 'window_end', 'computed_at',
      'error_code',
    ],
    key: ['kind', 'top_n', 'day'],
  },
  {
    name: 'owner_actions',
    columns: [
      'owner', 'action_request_id', 'kind', 'event_id', 'request_hash', 'result_ref', 'http_status', 'created_at',
    ],
    key: ['owner', 'action_request_id'],
  },
  { name: 'auth_failures', columns: ['hour', 'count'], key: ['hour'] },
  { name: 'daily_metrics', columns: ['day', 'key', 'value'], key: ['day', 'key'] },
  { name: 'legacy_mail_text', columns: ['event_id', 'created_at', 'text', 'expires_at'], key: ['event_id'], pageRows: 8 },
  { name: 'model_settings', columns: ['id', 'email_model', 'report_model', 'version'], key: ['id'] },
];

const iso = (ms: number | null | undefined): string | null => (ms ? new Date(ms).toISOString() : null);

export interface LedgerBackup {
  /** A new or interrupted ledger stays closed until the backup host has accounted for its copy. */
  serves(): Promise<boolean>;
  /** A job runs: nothing else may write the ledger. */
  holdsLedger(): boolean;
  /** When the job's next step is due, and when that of the job or the second copy is (ms; Infinity for none). */
  jobDue(): number;
  due(): number;
  /** Takes the steps due now: the second copy waits while a job runs. */
  step(): Promise<void>;
  report(now: number): BackupReport;
  /** What the owner's page says of it. */
  overview(): OverviewDict['backup'];
}

/** `putOff` says until when the guard puts off a new job, given when the last backup was complete (ms). */
export function ledgerBackup(
  storage: DurableObjectStorage,
  env: Env,
  putOff: (lastBackupAt: number | null) => number | null,
): LedgerBackup {
  const bucket = env.BACKUPS;
  const record = () => new ScheduledJob(JOBS['todofy-backup'], storage.kv);
  const heldUntil = (): number => {
    const { active, lastComplete } = job.manualFacts(storage, bucket);
    return (active ? null : putOff(lastComplete)) ?? 0;
  };
  const clock: BackupClock = () => {
    const own = record();
    return {
      slot: (at) => own.slot(at),
      owe: (now) => own.owe(now),
      due: () => Math.max(own.due(), heldUntil()),
      report: (now) => own.report(now),
      look: async (now, work) => (heldUntil() > now ? undefined : own.look(now, work)),
    };
  };
  const backup: D1BackupConfig = {
    format: 'todofy-d1-backup-v1',
    clock,
    tables: BACKUP_TABLES,
    order: 'rowid',
    // Six weeks, which the weekly backups of the former retention reached back.
    keep: 42,
    around: (name, backup, run) => step(`backup.${name}`, [`todofy-${backup}`], run),
  };
  // The clock and guard inspect the same saved daily job. Only the host runs it.
  const job = d1Backup(env.DB, backup);
  const host = d1StoreHost(storage, { db: env.DB, backup, restore: LEDGER_RESTORE, bucket, copies: env.BACKUP_COPIES });
  const maintenance = d1Gate();
  const jobDue = (): number => job.backupStatus(storage, bucket).due;

  return {
    async serves() {
      if (!bucket) return true;
      // A deployment hold permits reads of an existing ledger, but must never initiate a restore.
      if (flag(env, 'MAINTENANCE_MODE')) return maintenance(env.DB, () => Promise.resolve(false));
      const ready = await host.serves(nowMs()).catch(() => false);
      if (!ready) {
        const next = host.due(nowMs());
        const armed = await storage.getAlarm();
        if (armed === null || armed > next) await storage.setAlarm(next);
      }
      return ready;
    },
    holdsLedger: () => bucket !== undefined && job.manualFacts(storage, bucket).active,
    jobDue,
    due: () => host.due(nowMs()),
    step: () => host.step(nowMs()),
    report: (now) => host.report(now),
    overview() {
      const { backup } = host.report();
      const slots = record().slots();
      const failure = slots.findLast((slot) => slot.code !== '' && slot.tries > 0);
      const { bytes = 0, rows = 0 } = slots.findLast((slot) => slot.state === 'done')?.counts ?? {};
      const status = backup?.status ?? 'disabled';
      const waits = status !== 'disabled' && status !== 'running';
      return {
        status,
        last_backup_at: iso(backup?.last_backup_at),
        last_backup_key: backup?.last_key ?? null,
        last_backup_bytes: bytes,
        last_backup_rows: rows,
        last_failure_at: iso(failure?.ended),
        last_error_code: failure ? (failure.code === 'job_timeout' ? 'lease_expired' : 'storage_error') : null,
        next_backup_at: waits ? iso(Math.max(jobDue(), nowMs())) : null,
      };
    },
  };
}
