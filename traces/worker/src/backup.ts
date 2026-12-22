/**
 * The backup of the archive's index, its second copy and the restore (../../docs/storage.md), all of them the apps'
 * shared ones: @ziyixi/backup-kit writes the index every day into the bucket and names the archive's files in the
 * manifest; @ziyixi/backup-copy copies both into the Dropbox namespace `traces-copies` through Storage, which restores
 * that copy every month as its drill. The object restores itself: an empty index with a backup in the bucket is an
 * object that lost its data, and nobody has to notice it first.
 */
import {
  copyDue,
  copyFacts,
  copySignals,
  evidenceSource,
  newestOf,
  pullDue,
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
  LATEST,
  sqlBackup,
  sqlRestore,
  type BackupFacts,
  type BackupState,
  type BackupStorage,
} from '@ziyixi/backup-kit';
import { Severity } from '@ziyixi/proto/ops/v1/ops_pb';
import { LIVE_TABLES, SCHEMA_VERSION } from './store.ts';

export const BACKUP_FORMAT = 'traces-backup-v1';
/** 01:17 UTC: after the day that just ended is archived, clear of the other apps' daily backups. */
const RUN_MINUTE = 60 + 17;
/** A restore that failed is tried again this long after it. */
const RESTORE_AGAIN_MS = 3_600_000;
const CHECKED_KEY = 'restore_checked';
/** The refusals that say there is nothing to restore; any other leaves a backup unread, and is tried again. */
const NOTHING_TO_RESTORE: readonly string[] = ['backup_not_found', 'store_not_empty'];

/** What a new object found when it looked for a backup: nothing left to do, or when to look again. */
type Checked = { readonly done: true } | { readonly done: false; readonly again_at: number };

const job = sqlBackup({
  format: BACKUP_FORMAT,
  schemaVersion: SCHEMA_VERSION,
  runMinute: RUN_MINUTE,
  excludedTables: LIVE_TABLES,
  excluded: { tables: LIVE_TABLES },
  order: 'key',
  evidence: (sql) =>
    sql
      .exec<{
        key: string;
        rows: number;
        bytes: number;
        sha256: string;
      }>('SELECT key, rows, bytes, sha256 FROM archive ORDER BY day, part')
      .toArray(),
});
const restore = sqlRestore(job);

/** What the Ops status says of the backup (ops-status.ts). */
export interface BackupReport {
  /** The index waits for a restore: nothing is archived meanwhile. */
  readonly restoring: boolean;
  /** Null without the bucket. */
  readonly backup: BackupFacts | null;
  readonly copy: CopyFacts;
}

export class IndexBackup {
  private readonly storage: BackupStorage;
  private readonly bucket: R2Bucket | undefined;
  private readonly copies: BackupObjects | undefined;

  constructor(storage: BackupStorage, bucket: R2Bucket | undefined, copies: BackupObjects | undefined) {
    this.storage = storage;
    this.bucket = bucket;
    this.copies = copies;
  }

  /** The index is being restored, or it is not known yet whether it has to be: nothing may write to it. */
  settling(): boolean {
    return this.bucket !== undefined && (restore.restoreUnfinished(this.storage) || !this.checked());
  }

  private checked(): boolean {
    return this.storage.kv.get<Checked>(CHECKED_KEY)?.done === true || !job.storeIsEmpty(this.storage.sql);
  }

  /** The bucket has a backup this release could not start to restore. */
  private refused(): number | null {
    const checked = this.storage.kv.get<Checked>(CHECKED_KEY);
    return checked?.done === false && !this.checked() ? checked.again_at : null;
  }

  /** When the next step is due (ms); Infinity when none is. */
  due(now: number): number {
    const restoring = this.restoreDue(now);
    if (restoring !== null) return restoring;
    // On a new account the newest copy is on its way back from Dropbox into the empty bucket.
    const pull = pullDue(this.copyDeps());
    if (this.settling()) return pull === Infinity ? (this.refused() ?? now) : pull;
    return Math.min(job.backupStatus(this.storage, this.bucket).due, copyDue(this.copyDeps(), this.held()));
  }

  private restoreDue(now: number): number | null {
    const state = restore.restoreState(this.storage);
    if (state?.phase === 'failed') return (state.finished_at ?? now) + RESTORE_AGAIN_MS;
    return restore.restoreDue(this.storage, now);
  }

  /** The one step due at `now`, if any. */
  async step(now: number): Promise<void> {
    const state = restore.restoreState(this.storage);
    if (state?.phase === 'failed') await restore.startRestore(this.storage, this.bucket, state.backup, now);
    else if (state?.phase === 'running') await restore.restoreStep(this.storage, this.bucket, now);
    else if (this.settling() && pullDue(this.copyDeps()) === Infinity) await this.check(now);
    else if (!this.settling() && job.backupStatus(this.storage, this.bucket).due <= now)
      await job.runBackup(this.storage, this.bucket, now);
    else await runCopy(this.copyDeps(), now, this.held());
  }

  /** A new object's first step: starts the restore of the newest backup, if the bucket has one. */
  private async check(now: number): Promise<void> {
    const started = await restore.startRestore(this.storage, this.bucket, '', now);
    const done = started.ok || NOTHING_TO_RESTORE.includes(started.code);
    if (!started.ok) console.log(JSON.stringify({ restore: { not_started: started.code } }));
    const checked: Checked = done ? { done } : { done, again_at: now + RESTORE_AGAIN_MS };
    this.storage.kv.put(CHECKED_KEY, checked);
  }

  report(): BackupReport {
    return {
      restoring: restore.restoreUnfinished(this.storage) || this.refused() !== null,
      backup: job.backupStatus(this.storage, this.bucket).facts,
      copy: copyFacts(this.copyDeps()),
    };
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
        ...evidenceSource(BACKUP_FORMAT),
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
  };
}
