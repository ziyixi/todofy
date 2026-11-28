/**
 * LinksBackup (../../docs/backup.md): the daily backup's clock, a SQLite Durable Object (binding BACKUP_ALARM, one
 * object `backup-v1`) whose Alarm runs one step of backup-runner.ts and sets the next from the time it answers: STEP_MS
 * later while a job runs, else the next start (05:25 UTC, or a failed job's retry). There is no cron trigger. The
 * object stores its Alarm and the run ledger of ops.catalog.v1 (ops-catalog.ts); the backup's state stays in the
 * bucket's state.json.
 *
 * Every Alarm sets the next one, so once armed the backup depends on no other app. arm() sets the first and brings
 * back a lost one: Ops.status() calls it at each of Home's ticks, and the owner's first request under /_/ in each
 * isolate calls it too. With `due` (no backup state yet: the release that bound the bucket, or a lost state.json) it
 * brings the Alarm forward to now, so the first job starts at once.
 *
 * Ops.runOp() (backup_now) records a run here and brings the Alarm forward to now; the Alarm's run starts the run's job,
 * a manual one, and tells the ledger when it runs and when it ended. The Alarm and runOp run one at a time: both decide
 * on state.json, and while one waits for R2 another call could enter the object.
 */
import { DurableObject } from 'cloudflare:workers';
import type * as catalog from '@ziyixi/proto/ops/catalog/v1/op_catalog_wire';
import { backupNowState, runBackup, STEP_MS } from './backup-runner.ts';
import type { Env } from './env.ts';
import { OpRunStore } from './ops-catalog.ts';

export const BACKUP_OBJECT = 'backup-v1';

export class LinksBackup extends DurableObject<Env> {
  private readonly runs: OpRunStore;
  /** The end of the last Alarm run or runOp call: the next one starts after it. */
  private turn: Promise<void> = Promise.resolve();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.runs = new OpRunStore(ctx.storage);
  }

  /** Runs `work` once every Alarm run and runOp call before it ended. */
  private serially<T>(work: () => Promise<T>): Promise<T> {
    const result = this.turn.then(work);
    this.turn = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  /** Arms the Alarm at now when none is set, or when `due` and it is later; answers when it fires. */
  async arm(due = false): Promise<number> {
    const now = Date.now();
    const at = await this.ctx.storage.getAlarm();
    if (at !== null && (!due || at <= now)) return at;
    await this.ctx.storage.setAlarm(now);
    return now;
  }

  /**
   * ops.catalog.v1 runOp (ops.ts read the input first): the recorded run of its run_id, or a new one, refused or
   * queued; a queued one has brought the Alarm forward to now. Rejects with invalid_input, or with an error (unavailable
   * to Home) when the bucket or this object's storage fails, having recorded nothing.
   */
  runOp(input: unknown): Promise<catalog.OpRun> {
    return this.serially(() => {
      const now = Date.now();
      const bucket = this.env.BACKUPS;
      return this.runs.run(input, now, {
        configured: bucket !== undefined,
        state: () => (bucket ? backupNowState(bucket, now) : Promise.reject(new Error('unavailable'))),
        start: async () => {
          await this.arm(true);
        },
      });
    });
  }

  /** ops.catalog.v1 getOpRun: the run's state from the ledger alone, or null when there is none. */
  getOpRun(runId: string): catalog.OpRun | null {
    return this.runs.read(runId);
  }

  override alarm(): Promise<void> {
    return this.serially(async () => {
      const now = Date.now();
      let run: { step: string; next: number | null; error?: string };
      try {
        const ran = await runBackup(this.env, now, this.runs.queued());
        // The ledger follows a backup_now run's job: started, then ended (state.json keeps its end).
        this.runs.settle(ran, now);
        run = { step: ran.step, next: ran.next };
      } catch (error) {
        // R2 did not answer for state.json: the step runs again STEP_MS later.
        run = { step: 'error', next: now + STEP_MS, error: error instanceof Error ? error.name : 'unknown' };
      }
      // Without the bucket (local dev) nothing is scheduled; arm() starts again once it is bound.
      if (run.next !== null) await this.ctx.storage.setAlarm(Math.max(run.next, now + 1000));
      // One line per run, once the next Alarm is set: the step, the next time and an error's name, never content.
      console.log(JSON.stringify({ backup: run }));
    });
  }
}

/** The one LinksBackup object, or null when it is not bound (local dev). */
export function backupObject(env: Env): DurableObjectStub<LinksBackup> | null {
  const namespace = env.BACKUP_ALARM;
  return namespace ? namespace.get(namespace.idFromName(BACKUP_OBJECT)) : null;
}

/** Arms the backup's Alarm (LinksBackup.arm) when the object is bound. */
export async function armBackup(env: Env, due = false): Promise<void> {
  await backupObject(env)?.arm(due);
}
