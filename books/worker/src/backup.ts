/**
 * The daily backup, its second copy and the restore (../../docs/backup.md), all of them the apps' shared ones:
 * @ziyixi/backup-kit writes the tables into the private bucket `books-backups` and names the owner's own files there in
 * the manifest; @ziyixi/backup-copy copies both into the Dropbox namespace `books-copies` through Storage, each file
 * once, which restores that copy every month as its drill. The object restores itself: an empty shelf with a backup in
 * the bucket is an object that lost its data, and nobody has to notice it first. The converted books are in no backup:
 * after a restore every book goes back to the converter.
 */
import {
  copyDue,
  copyFacts,
  copySignals,
  copyStale,
  evidenceSource,
  newestOf,
  PULL_KEY,
  pullDue,
  pullWaits,
  runCopy,
  type BackupObjects,
  type CopyDeps,
  type CopyFacts,
  type PullState,
} from '@ziyixi/backup-copy';
import {
  BACKUP_KEY,
  BACKUP_ROOT,
  BACKUP_STALE_MS,
  backupOps,
  backupStatusView,
  LATEST,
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
import { Book_State as State } from '@ziyixi/proto/books/ui/v1/library_pb';
import { Severity } from '@ziyixi/proto/ops/v1/ops_pb';
import { partKey } from './files.ts';
import { DERIVED_TABLES, SCHEMA_VERSION, Store } from './store.ts';

export const BACKUP_FORMAT = 'books-backup-v1';
/** 07:29 UTC: clear of the other apps' daily backups. */
const RUN_MINUTE = 7 * 60 + 29;
/** A restore that failed is tried again this long after it. */
const RESTORE_AGAIN_MS = 3_600_000;
/** A new object asks Storage this long whether it holds a copy; then an empty shelf is better than none. */
const PATIENCE_MS = 3_600_000;
const CHECKED_KEY = 'restore_checked';
/** The refusals that say there is nothing to restore; any other leaves a backup unread, and is tried again. */
const NOTHING_TO_RESTORE: readonly string[] = ['backup_not_found', 'store_not_empty'];
/** `meta` rows a backup leaves out: the store's own version, which a new object has too. */
const EXCLUDED_META = 'schema_version';

/** What a new object found when it looked for a backup: nothing left to do, or when to look again. */
type Checked = { readonly done: true } | { readonly done: false; readonly again_at: number };

/** The owner's files as the manifest names them, once each is whole: a part on its way may still be sent again. */
function originals(sql: SqlStorage) {
  return sql
    .exec<{ book: string; part: number; bytes: number; sha256: string }>(
      `SELECT book, part, bytes, sha256 FROM parts
        WHERE book IN (SELECT id FROM books WHERE state != ?) ORDER BY book, part`,
      State.UPLOADING,
    )
    .toArray()
    .map(({ book, part, bytes, sha256 }) => ({ key: partKey(book, part), rows: 0, bytes, sha256 }));
}

const job = sqlBackup({
  format: BACKUP_FORMAT,
  schemaVersion: SCHEMA_VERSION,
  runMinute: RUN_MINUTE,
  excludedTables: DERIVED_TABLES,
  excluded: { tables: DERIVED_TABLES, meta_keys: [EXCLUDED_META] },
  order: 'key',
  rowFilters: { meta: `key != '${EXCLUDED_META}'` },
  evidence: originals,
});
const restore = sqlRestore(job, {
  // The converted files are not in the backup, nor is what the converter was doing.
  finish: (sql, _state, now) => {
    const store = new Store(sql);
    for (const book of store.books())
      if (book.state !== State.UPLOADING) store.enqueue({ ...book, revision: 0, indexed: 0 }, now);
  },
});

/** What the Ops status says of the backup (ops-status.ts). */
export interface BackupReport {
  /** The shelf waits for a restore: every other call is refused. */
  readonly restoring: boolean;
  /** Null without the bucket. */
  readonly backup: BackupFacts | null;
  readonly copy: CopyFacts;
}

export class ShelfBackup {
  private readonly storage: BackupStorage;
  private readonly bucket: R2Bucket;
  private readonly copies: BackupObjects | undefined;

  constructor(storage: BackupStorage, bucket: R2Bucket, copies: BackupObjects | undefined) {
    this.storage = storage;
    this.bucket = bucket;
    this.copies = copies;
  }

  /** The shelf is being restored, or it is not known yet whether it has to be: nothing may write to it. */
  settling(): boolean {
    return restore.restoreUnfinished(this.storage) || !this.checked();
  }

  private checked(): boolean {
    return this.storage.kv.get<Checked>(CHECKED_KEY)?.done === true || !job.storeIsEmpty(this.storage.sql);
  }

  /** The bucket has a backup this release could not start to restore. */
  private refused(): number | null {
    const checked = this.storage.kv.get<Checked>(CHECKED_KEY);
    return checked?.done === false && !this.checked() ? checked.again_at : null;
  }

  /**
   * When to go on with the newest copy, which may still come back from Dropbox on a new account; Infinity once it
   * cannot. A copy that was found is waited for however long it takes.
   */
  private pull(now: number): number {
    const deps = this.copyDeps();
    // A Storage that does not know this app yet holds no copy of it.
    if (pullWaits(deps) === 'caller_not_allowed') return Infinity;
    const state = this.storage.kv.get<PullState>(PULL_KEY);
    if (state?.phase !== 'listing') return pullDue(deps);
    const enough = state.started_at + PATIENCE_MS;
    return now >= enough ? Infinity : Math.min(enough, pullDue(deps));
  }

  /** When the next step is due (ms); Infinity when none is. */
  due(now: number): number {
    const restoring = this.restoreDue(now);
    if (restoring !== null) return restoring;
    if (this.settling()) {
      const pull = this.pull(now);
      return pull === Infinity ? (this.refused() ?? now) : pull;
    }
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
    else if (this.settling() && this.pull(now) === Infinity) await this.check(now);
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

  /** Starts (or resumes) the restore of `named`, or of the newest complete backup when it is empty. */
  start(named: string, now: number): Promise<StartedRestore> {
    return restore.startRestore(this.storage, this.bucket, named, now);
  }

  report(): BackupReport {
    return {
      restoring: restore.restoreUnfinished(this.storage) || this.refused() !== null,
      backup: job.backupStatus(this.storage, this.bucket).facts,
      copy: copyFacts(this.copyDeps()),
    };
  }

  /** The owner's view (common.backup.v1). */
  status(now: number): BackupStatusView {
    const { backup, copy } = this.report();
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
