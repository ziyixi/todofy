/**
 * The whole backup of an object that keeps its own rows and restores itself: `backupHost` (host.ts), and before it the
 * way back (restore.ts). An empty store that has a backup is an object that lost its data, and nobody has to notice it
 * first: its first steps fetch the newest second copy from Dropbox when the bucket is empty too (a new account), look for
 * the newest backup and restore it. Until that is settled nothing may write to the store: the app refuses its calls
 * while `settling()`, and nothing else of the backup runs.
 *
 *   this.backup = storeHost(ctx.storage, { job, restore: sqlRestore(job), bucket: env.BACKUPS, copies: env.BACKUP_COPIES });
 */
import { copyStale, PULL_KEY, pullDue, pullWaits, runCopy, type PullState } from '@ziyixi/backup-copy';
import { joinParts, statusSignal } from '@ziyixi/ops-kit';
import { Severity } from '@ziyixi/proto/ops/v1/ops_pb';
import {
  backupHost,
  backupReport,
  copyDeps,
  type BackupHost,
  type BackupHostConfig,
  type BackupReport,
} from './host.ts';
import { BACKUP_STALE_MS, type BackupStorage } from './job.ts';
import type { SqlRestore, StartedRestore } from './restore.ts';
import { backupStatusView, restoreView, secondCopyView, verificationView, type BackupStatusView } from './status.ts';
import type { SqlBackup } from './write.ts';

/** A restore that failed, and one that could not start, are tried again this long after it. */
export const RESTORE_AGAIN_MS = 3_600_000;
/** A new object asks Storage this long whether it holds a copy; then an empty store is better than none. */
export const PULL_PATIENCE_MS = 3_600_000;
/** What a new object found when it looked for a backup (the object's KV). */
export const SETTLED_KEY = 'restore_checked';
/** The refusals that say there is nothing to restore; any other leaves a backup unread, and is tried again. */
const NOTHING_TO_RESTORE: readonly string[] = ['backup_not_found', 'store_not_empty'];

/** Nothing left to look for, or when to look again. */
type Settled = { readonly done: true } | { readonly done: false; readonly again_at: number };

export interface StoreHostConfig extends BackupHostConfig {
  /** The object's own rows. */
  readonly job: SqlBackup;
  readonly restore: SqlRestore;
}

export interface StoreReport extends BackupReport {
  /** The store waits for a restore: the app does not serve. */
  readonly restoring: boolean;
}

export interface StoreHost extends Omit<BackupHost, 'due' | 'report'> {
  due(now: number): number;
  report(now?: number): StoreReport;
  /** The store is being restored, or it is not known yet whether it has to be: nothing may write to it. */
  settling(): boolean;
  /** Starts (or resumes) the restore of `named`, or of the newest complete backup when it is empty. */
  start(named: string, now: number): Promise<StartedRestore>;
  /** The owner's view (common.backup.v1). */
  status(now: number): BackupStatusView;
}

export function storeHost(storage: BackupStorage, config: StoreHostConfig): StoreHost {
  const { job, restore, bucket } = config;
  const host = backupHost(storage, config);

  /** What the first look found; `done` once there are rows, however they came. */
  function settled(): Settled | null {
    if (!job.storeIsEmpty(storage.sql)) return { done: true };
    return storage.kv.get<Settled>(SETTLED_KEY) ?? null;
  }
  const settling = () => bucket !== undefined && (restore.restoreUnfinished(storage) || settled()?.done !== true);

  /** When to go on fetching the newest second copy; Infinity once there is none to wait for. */
  function pull(now: number): number {
    const copy = copyDeps(storage, config);
    // A Storage that does not know this app yet holds no copy of it.
    if (pullWaits(copy) === 'caller_not_allowed') return Infinity;
    const state = storage.kv.get<PullState>(PULL_KEY);
    // A copy that was found is waited for however long it takes.
    if (state?.phase !== 'listing') return pullDue(copy);
    const enough = state.started_at + PULL_PATIENCE_MS;
    return now >= enough ? Infinity : Math.min(enough, pullDue(copy));
  }

  /** Starts the restore of the newest backup, if there is one. */
  async function look(now: number): Promise<void> {
    const started = await restore.startRestore(storage, bucket, '', now);
    if (!started.ok) console.log(JSON.stringify({ restore: { not_started: started.code } }));
    const done = started.ok || NOTHING_TO_RESTORE.includes(started.code);
    storage.kv.put(SETTLED_KEY, (done ? { done } : { done, again_at: now + RESTORE_AGAIN_MS }) satisfies Settled);
  }

  function due(now: number): number {
    const restored = restore.restoreState(storage);
    if (restored?.phase === 'failed') return (restored.finished_at ?? now) + RESTORE_AGAIN_MS;
    const restoring = restore.restoreDue(storage, now);
    if (restoring !== null) return restoring;
    if (!settling()) return host.due();
    const pulling = pull(now);
    if (pulling !== Infinity) return pulling;
    const found = settled();
    return found?.done === false ? found.again_at : now;
  }

  const report = (now?: number): StoreReport => ({
    ...host.report(now),
    restoring: restore.restoreUnfinished(storage) || settled()?.done === false,
  });

  return {
    ...host,
    due,
    async step(now) {
      const restored = restore.restoreState(storage);
      if (restored?.phase === 'failed') await restore.startRestore(storage, bucket, restored.backup, now);
      else if (restored?.phase === 'running') await restore.restoreStep(storage, bucket, now);
      else if (!settling()) await host.step(now);
      else if (pull(now) !== Infinity) await runCopy(copyDeps(storage, config), now);
      else {
        await look(now);
        // Nothing to come back from: the day's backup is over as well, before the first rows come.
        if (!settling()) await host.step(now);
      }
    },
    report,
    settling,
    start: (named, now) => restore.startRestore(storage, bucket, named, now),
    status(now) {
      const { backup, copy, verify } = report();
      const restored = restore.restoreState(storage);
      return backupStatusView(backup, {
        restore: restored === undefined ? null : restoreView(restored, restore.restoreProgress(restored)),
        second_copy: copy === null ? null : secondCopyView(copy, copyStale(copy, now, BACKUP_STALE_MS)),
        verification: verificationView(verify),
      });
    },
  };
}

/** A status's part about the store and its backup: `maintenance_mode` while it waits for a restore, then `backupReport`. */
export function storeReport(report: StoreReport, now: number) {
  const waits = report.restoring ? [statusSignal('maintenance_mode', Severity.CRITICAL, {})] : [];
  return joinParts(backupReport(report, now), { signals: waits });
}
