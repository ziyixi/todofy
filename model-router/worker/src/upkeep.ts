/**
 * What RouterEngine does beside the calls, from its Alarm: the two declared jobs (jobs.ts; docs/jobs.md), the daily backup
 * of the request log and the daily end of what is too old, and the backup's restore drill (drill.ts). The backup, its
 * check and the operations Home starts are @ziyixi/backup-kit's `backupHost`. All of its state is in the object's own
 * storage, which no backup holds; calls go on meanwhile.
 */
import { BACKUP_KEY, drillDue, drillRecord, drillTick, type DrillRecord } from '@ziyixi/backup-kit';
import { backupHost, type BackupHost, type BackupReport } from '@ziyixi/backup-kit/host';
import type { OpRunOutcome } from '@ziyixi/ops-kit';
import { ScheduledJob, type JobReport } from '@ziyixi/worker-jobs';
import { routerBackup } from './backup.ts';
import { DRILL_PACE, DrillTable } from './drill.ts';
import { JOBS } from './jobs.ts';
import { callerPause, OPERATION_TABLE, pauseHost, type CallerPause } from './ops-catalog.ts';
import type { Store } from './store.ts';
import type { Env } from './types.ts';

/** What Ops reports of the object (ops.ts). */
export interface UpkeepReport extends BackupReport {
  readonly drill: DrillRecord | null;
  readonly pause: CallerPause | null;
  readonly cleanup: JobReport;
}

/**
 * One time, until the object has run it: the state of the former backups, their drill and their run ledger (it held a
 * job's `cursor`) go, so the first backup in this release's format follows at once.
 */
export function forgetFormerBackups({ kv, sql }: Pick<DurableObjectStorage, 'kv' | 'sql'>): void {
  const ledger = sql.exec<{ name: string }>('PRAGMA table_info(op_runs)').toArray();
  if (!ledger.some(({ name }) => name === 'cursor')) return;
  for (const key of [BACKUP_KEY, 'last-backup', 'daily-prune', 'restore-drill']) kv.delete(key);
  for (const table of ['op_runs', 'ops_pause', 'drill_requests']) sql.exec(`DROP TABLE IF EXISTS ${table}`);
}

export class Upkeep {
  private readonly storage: DurableObjectStorage;
  private readonly env: Env;
  private readonly store: Store;
  private readonly backup: BackupHost;
  private readonly cleanup: ScheduledJob;
  private readonly scratch: DrillTable;

  constructor(storage: DurableObjectStorage, env: Env, store: Store) {
    this.storage = storage;
    this.env = env;
    this.store = store;
    forgetFormerBackups(storage);
    const job = routerBackup(env);
    this.backup = backupHost(storage, {
      job,
      bucket: env.BACKUPS,
      operations: OPERATION_TABLE,
      hosts: { pause_background_callers: pauseHost(storage.kv, () => env.MAINTENANCE_MODE === 'true') },
    });
    this.cleanup = new ScheduledJob(JOBS['model-router-cleanup'], storage.kv);
    this.scratch = new DrillTable(storage, env, job);
  }

  /** When the next step is due. */
  due(now: number): number {
    return Math.min(this.backup.due(), this.cleanup.due(), this.scratch.due(), this.drillDue(now));
  }

  /** Takes the steps due at `now`. */
  async step(now: number): Promise<void> {
    await this.cleanup.look(now, async () => {
      await this.store.cleanup(now);
      return { done: {} };
    });
    await this.backup.step(now);
    await this.scratch.step(now);
    if (this.drillDue(now) <= now) await drillTick(this.storage.kv, this.scratch, now, this.env.BUILD_SHA);
  }

  /** When the drill's record is next looked at: never before a first backup. */
  private drillDue(now: number): number {
    if (!this.backup.report().backup?.last_key) return Infinity;
    return drillDue(drillRecord(this.storage.kv), now, this.env.BUILD_SHA, DRILL_PACE);
  }

  report(now: number): UpkeepReport {
    return {
      ...this.backup.report(now),
      drill: drillRecord(this.storage.kv),
      pause: this.pause(now),
      cleanup: this.cleanup.report(now),
    };
  }

  /** pause_background_callers' pause in force at `now` (ops-catalog.ts). */
  pause(now: number): CallerPause | null {
    return callerPause(this.storage.kv, now);
  }

  runOp(input: unknown, now: number): OpRunOutcome {
    return this.backup.runOp(input, now);
  }

  getOpRun(runId: string, now: number): OpRunOutcome {
    return this.backup.getOpRun(runId, now);
  }
}
