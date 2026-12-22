/**
 * MoneyState's daily backup, its second copy and the restore (../../docs/backup.md), all of them the apps' shared ones:
 * @ziyixi/backup-kit writes every table into the private bucket `money-backups` (binding BACKUPS), read by primary key,
 * and restores one into an empty store; @ziyixi/backup-copy copies the newest complete backup into the Dropbox namespace
 * `money-copies` through Storage's BackupObjects (binding BACKUP_COPIES), which restores that copy every month into a
 * scratch database as its drill. This module holds what is the app's: the format, what a backup leaves out, when it
 * runs, and the order of the three jobs in the object's one Alarm.
 *
 * A step of a job runs per Alarm: an unfinished restore first and alone, then the backup, then the copy, which waits
 * while a backup runs. Without the bucket nothing is ever due. Logs carry keys, counts and codes only, never a row.
 */
import {
  copyDue,
  copyFacts,
  copySignals,
  copyStale,
  newestOf,
  partObjects,
  runCopy,
  type BackupObjects,
  type CopyDeps,
  type CopyFacts,
} from '@ziyixi/backup-copy';
import {
  BACKUP_KEY,
  BACKUP_ROOT,
  BACKUP_STALE_MS,
  backupOps,
  backupStatusView,
  LATEST,
  manifestParts,
  restoreView,
  secondCopyView,
  sqlBackup,
  sqlRestore,
  type BackupFacts,
  type BackupState,
  type BackupStatusView,
  type BackupStorage,
  type StartedRestore,
} from '@ziyixi/backup-kit';
import { ScheduledJob, type JobReport } from '@ziyixi/worker-jobs';
import { Severity } from '@ziyixi/proto/ops/v1/ops_pb';
import { step } from '@ziyixi/tracing';
import { JOBS } from './jobs.ts';
import { SCHEMA_VERSION } from './store.ts';

export const BACKUP_FORMAT = 'money-backup-v1';
/** Request IDs are answered again for a day only: no data. */
const EXCLUDED_TABLES: readonly string[] = ['requests'];
/** `meta` rows a backup leaves out: the store's own version, which a new object has too, and the last refusal. */
const EXCLUDED_META: readonly string[] = ['refusal', 'schema_version'];

const job = sqlBackup({
  format: BACKUP_FORMAT,
  schemaVersion: SCHEMA_VERSION,
  clock: (kv) => new ScheduledJob(JOBS['money-backup'], kv),
  excludedTables: EXCLUDED_TABLES,
  excluded: { tables: EXCLUDED_TABLES, meta_keys: EXCLUDED_META },
  order: 'key',
  rowFilters: { meta: `key NOT IN (${EXCLUDED_META.map((key) => `'${key}'`).join(',')})` },
  around: (name, id, run) => step(`backup.${name}`, [`money-${id}`], run),
});
const restore = sqlRestore(job);

/** What the Ops status says of the backup (ops-status.ts). */
export interface BackupReport {
  /** A restore is unfinished: every other call is refused. */
  readonly restoring: boolean;
  /** Null without the bucket. */
  readonly backup: BackupFacts | null;
  readonly copy: CopyFacts;
  /** The scheduled job's record. */
  readonly job: JobReport | null;
}

export class LedgerBackup {
  private readonly storage: BackupStorage;
  private readonly bucket: R2Bucket | undefined;
  private readonly copies: BackupObjects | undefined;

  constructor(storage: BackupStorage, bucket: R2Bucket | undefined, copies: BackupObjects | undefined) {
    this.storage = storage;
    this.bucket = bucket;
    this.copies = copies;
  }

  /** A restore that is not done, failed included: the object answers nothing but its status and the restore's resume. */
  restoring(): boolean {
    return restore.restoreUnfinished(this.storage);
  }

  /** When the Alarm's next step is due (ms); Infinity when none is. */
  due(now: number): number {
    return (
      restore.restoreDue(this.storage, now) ??
      Math.min(job.backupStatus(this.storage, this.bucket).due, copyDue(this.copyDeps(), this.held()))
    );
  }

  /** The one step due at `now`, if any. */
  async step(now: number): Promise<void> {
    if (this.restoring()) await restore.restoreStep(this.storage, this.bucket, now);
    else if (job.backupStatus(this.storage, this.bucket).due <= now)
      await job.runBackup(this.storage, this.bucket, now);
    else await runCopy(this.copyDeps(), now, this.held());
  }

  /** Starts (or resumes) the restore of `named`, or of the newest complete backup when it is empty. */
  start(named: string, now: number): Promise<StartedRestore> {
    return restore.startRestore(this.storage, this.bucket, named, now);
  }

  report(now: number): BackupReport {
    return {
      restoring: this.restoring(),
      backup: job.backupStatus(this.storage, this.bucket).facts,
      copy: copyFacts(this.copyDeps()),
      job: this.bucket ? job.jobReport(this.storage, now) : null,
    };
  }

  /** The owner's view (common.backup.v1). */
  status(now: number): BackupStatusView {
    const { backup, copy } = this.report(now);
    const restored = restore.restoreState(this.storage);
    return backupStatusView(backup, {
      restore: restored === undefined ? null : restoreView(restored, restore.restoreProgress(restored)),
      second_copy: secondCopyView(copy, copyStale(copy, now, BACKUP_STALE_MS)),
    });
  }

  /** A backup job runs: the copy waits. */
  private held(): boolean {
    return Boolean(this.storage.kv.get<BackupState>(BACKUP_KEY)?.job);
  }

  private copyDeps(): CopyDeps {
    return {
      kv: this.storage.kv,
      copies: this.copies,
      source: {
        bucket: this.bucket,
        objects: (manifest, prefix) =>
          partObjects(manifestParts(manifest, prefix, BACKUP_FORMAT, ({ tables }) => tables)),
        pullRoot: BACKUP_ROOT,
        pullLatest: LATEST,
      },
      newest: newestOf(this.storage.kv.get<BackupState>(BACKUP_KEY)),
    };
  }
}

/** ops-v1's counters and signals of the backup and its second copy; none without the bindings. */
export function backupSignals(report: BackupReport, now: number) {
  const { counters, signals, lastBackupAt } = backupOps(report.backup, now, {
    critical: Severity.CRITICAL,
    warning: Severity.WARNING,
  });
  const copy = copySignals(report.copy, now, BACKUP_STALE_MS, Severity.WARNING);
  return {
    counters: { ...counters, ...copy.counters },
    signals: [...signals, ...copy.signals],
    lastBackupAt,
    jobs: report.job ? [report.job] : [],
  };
}
