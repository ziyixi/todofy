/**
 * The whole backup of an object that keeps its own rows and restores itself: `backupHost` (host.ts), and before it the
 * way back (restore.ts). An empty store that has a backup is an object that lost its data, and nobody has to notice it
 * first: its first steps fetch the newest second copy from Dropbox when the bucket is empty too (a new account), look for
 * the newest backup and restore it. Until that is settled nothing may write to the store: the app refuses its calls
 * while `settling()`, and nothing else of the backup runs.
 *
 *   this.backup = storeHost(ctx.storage, { job, restore: sqlRestore(job), bucket: env.BACKUPS, copies: env.BACKUP_COPIES });
 *
 * A Storage that says nothing for an hour, or has no Dropbox yet, does not keep the app closed: it serves its empty
 * store and goes on asking. A copy that turns up later closes it again and is restored, as long as the store is still
 * empty; rows that came meanwhile are never touched. Then the status says that an older backup waits (`unrestored`), and
 * the owner's RestoreBackup of it takes its place: after a backup of those rows.
 */
import { copyStale, runCopy } from '@ziyixi/backup-copy';
import { joinParts, statusSignal } from '@ziyixi/ops-kit';
import { Severity } from '@ziyixi/proto/ops/v1/ops_pb';
import { findings, type Unrestored } from './findings.ts';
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
import {
  backupStatusView,
  restoreView,
  secondCopyView,
  verificationView,
  wireTime,
  type BackupStatusView,
  type RestoreView,
} from './status.ts';
import type { SqlBackup } from './write.ts';

export { EXPECT_MS, PULL_PATIENCE_MS, SETTLED_KEY, type Unrestored } from './findings.ts';

/** A restore that failed, and one that could not start, are tried again this long after it. */
export const RESTORE_AGAIN_MS = 3_600_000;
/** The refusals that say there is nothing to restore; any other leaves a backup unread, and is tried again. */
const NOTHING_TO_RESTORE: readonly string[] = ['backup_not_found', 'store_not_empty'];

/** A restore that started or goes on, or why there is none. */
export type StartedStore = { readonly ok: true } | Extract<StartedRestore, { readonly ok: false }>;

export interface StoreHostConfig extends BackupHostConfig {
  /** The object's own rows. */
  readonly job: SqlBackup;
  readonly restore: SqlRestore;
}

export interface StoreReport extends BackupReport {
  /** The store waits for a restore: the app does not serve. */
  readonly restoring: boolean;
  /** The app serves, and an older backup is not in its rows. */
  readonly unrestored: Unrestored | null;
}

export interface StoreHost extends Omit<BackupHost, 'due' | 'report'> {
  due(now: number): number;
  report(now?: number): StoreReport;
  /** The store is being restored, or it is not known yet whether it has to be: nothing may write to it. */
  settling(): boolean;
  /**
   * Also while the app serves an empty store and Storage says that it is not ready to look for a copy: for what comes by
   * itself and comes again later, such as a daily hand-over or a device that syncs. It would stand in the copy's way.
   */
  expecting(now: number): boolean;
  /**
   * Starts (or resumes) the restore of `named`, or of the newest complete backup when it is empty. Into an empty store;
   * only the backup that waits `unrestored` goes over the rows there are, after a backup of them.
   */
  start(named: string, now: number): Promise<StartedStore>;
  /** The owner's view (common.backup.v1). */
  status(now: number): BackupStatusView;
}

export function storeHost(storage: BackupStorage, config: StoreHostConfig): StoreHost {
  const { job, restore, bucket } = config;
  const host = backupHost(storage, config);
  const found = findings(storage, config);
  const settling = () => bucket !== undefined && (restore.restoreUnfinished(storage) || !found.serves());
  const refused = (started: StartedRestore): started is Extract<StartedRestore, { readonly ok: false }> => {
    if (!started.ok) console.log(JSON.stringify({ restore: { not_started: started.code } }));
    return !started.ok;
  };

  /** Starts the restore of the newest backup, if there is one. */
  async function look(now: number): Promise<void> {
    const started = await restore.startRestore(storage, bucket, '', now);
    if (!refused(started)) found.record({ done: true });
    else if (started.code === 'backup_not_found' && found.unanswered()) found.record({ done: false, open: true });
    else if (NOTHING_TO_RESTORE.includes(started.code)) found.record({ done: true });
    else found.record({ done: false, again_at: now + RESTORE_AGAIN_MS });
  }

  const backedUp = () => (job.backupStatus(storage, bucket).facts?.last_backup_at ?? null) !== null;

  /** The owner's choice: first a backup of the rows there are (`start` forgot every earlier one), then the chosen one. */
  async function replace(over: string, now: number): Promise<void> {
    if (!backedUp()) {
      await host.step(now);
      return;
    }
    const started = await restore.startRestore(storage, bucket, over, now, { replace: true });
    // One that cannot be read leaves the rows as they are and goes on waiting.
    found.record(refused(started) ? { done: false, open: true } : { done: true });
  }

  /** The next step of a store that does not serve and has no restore under way. */
  async function settle(now: number): Promise<void> {
    const chosen = found.chosen();
    if (chosen !== null) await replace(chosen.over, now);
    else if (found.pullDue(now) !== Infinity) await runCopy(copyDeps(storage, config), now);
    else {
      await look(now);
      // Nothing to come back from: the day's backup is over as well, before the first rows come.
      if (!settling()) await host.step(now);
    }
  }

  function due(now: number): number {
    const restored = restore.restoreState(storage);
    if (restored?.phase === 'failed') return (restored.finished_at ?? now) + RESTORE_AGAIN_MS;
    const restoring = restore.restoreDue(storage, now);
    if (restoring !== null) return restoring;
    if (!settling()) return host.due();
    if (found.chosen() !== null) return backedUp() ? now : host.due();
    const pulling = found.pullDue(now);
    if (pulling !== Infinity) return pulling;
    const settled = found.settled();
    return settled !== null && 'again_at' in settled ? settled.again_at : now;
  }

  const report = (now?: number): StoreReport => ({
    ...host.report(now),
    restoring: restore.restoreUnfinished(storage) || (settling() && found.known()),
    unrestored: found.unrestored(now ?? 0),
  });

  /** The restore as the owner sees it: the one that waits for them first, then the one that ran. */
  function restoreOf(now: number): RestoreView | null {
    const chosen = found.chosen();
    if (chosen !== null) return { backup: chosen.over, state: 'running', start_time: wireTime(chosen.since) };
    const late = found.unrestored(now);
    if (late !== null)
      return { backup: late.backup, state: 'failed', start_time: wireTime(late.at), error_code: late.code };
    const restored = restore.restoreState(storage);
    return restored === undefined ? null : restoreView(restored, restore.restoreProgress(restored));
  }

  return {
    ...host,
    due,
    async step(now) {
      const restored = restore.restoreState(storage);
      if (restored?.phase === 'failed') await restore.startRestore(storage, bucket, restored.backup, now);
      else if (restored?.phase === 'running') await restore.restoreStep(storage, bucket, now);
      else if (settling()) await settle(now);
      else await host.step(now);
    },
    report,
    settling,
    expecting: (now) => settling() || found.expecting(now),
    async start(named, now) {
      const chosen = found.chosen()?.over;
      if (chosen !== undefined)
        return ['', chosen].includes(named) ? { ok: true } : { ok: false, code: 'restore_running' };
      const late = found.unrestored(now);
      if (late?.code !== 'store_not_empty' || late.backup !== named)
        return restore.startRestore(storage, bucket, named, now);
      job.startOver(storage, now);
      found.record({ done: false, over: named, since: now });
      return { ok: true };
    },
    status(now) {
      const { backup, copy, verify } = report(now);
      return backupStatusView(backup, {
        restore: restoreOf(now),
        second_copy: copy === null ? null : secondCopyView(copy, copyStale(copy, now, BACKUP_STALE_MS)),
        verification: verificationView(verify),
      });
    },
  };
}

/**
 * A status's part about the store and its backup, `backupReport` included: `maintenance_mode` while the store waits for
 * a restore, and with a code (`store_not_empty`: 1) while the app serves without an older backup's rows.
 */
export function storeReport(report: StoreReport, now: number) {
  const { restoring, unrestored } = report;
  const waits =
    restoring || unrestored
      ? [statusSignal('maintenance_mode', Severity.CRITICAL, unrestored && !restoring ? { [unrestored.code]: 1 } : {})]
      : [];
  return joinParts(backupReport(report, now), { signals: waits });
}
