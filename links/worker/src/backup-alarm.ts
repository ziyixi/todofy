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
 * a manual one, and tells the ledger when it runs and when it ended. After the backup's step, a step of its second copy
 * into Dropbox (second-copy.ts) when one is due, never while a job runs; its state is this object's key `second_copy`.
 * The Alarm and runOp run one at a time (serial.ts): both decide on state.json, and while one waits for R2 another call
 * could enter the object.
 */
import { DurableObject } from 'cloudflare:workers';
import { RETRY_MS as COPY_RETRY_MS, type CopyFacts } from '@ziyixi/backup-copy';
import type * as catalog from '@ziyixi/proto/ops/catalog/v1/op_catalog_wire';
import { backupLatest, backupNowState, runBackup, STEP_MS } from './backup-runner.ts';
import type { Env } from './env.ts';
import { OpRunStore } from './ops-catalog.ts';
import { runSecondCopy, secondCopyFacts } from './second-copy.ts';
import { serial } from './serial.ts';

export const BACKUP_OBJECT = 'backup-v1';

export class LinksBackup extends DurableObject<Env> {
  private readonly runs: OpRunStore;
  /** Runs an Alarm run or a runOp call once every one before it ended. */
  private readonly serially = serial();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.runs = new OpRunStore(ctx.storage);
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

  /** The second copy's facts (second-copy.ts) for Ops: one read of state.json, none without the binding. */
  async secondCopy(): Promise<CopyFacts> {
    const bucket = this.env.BACKUPS;
    const latest = this.env.BACKUP_COPIES && bucket ? (await backupLatest(bucket)).latest : null;
    return secondCopyFacts(this.env, this.ctx.storage.kv, latest);
  }

  /**
   * A step of the second copy after the backup's (second-copy.ts), never while a job runs; answers when the next is due.
   * Without the binding it reads nothing (Infinity); a state.json that does not answer tries again a minute later.
   */
  private async copyStep(now: number): Promise<number> {
    const bucket = this.env.BACKUPS;
    if (!this.env.BACKUP_COPIES || !bucket) return Infinity;
    try {
      const { latest, running } = await backupLatest(bucket);
      return await runSecondCopy(this.env, this.ctx.storage.kv, latest, now, running);
    } catch {
      return now + COPY_RETRY_MS;
    }
  }

  override alarm(): Promise<void> {
    return this.serially(async () => {
      const now = Date.now();
      let run: { step: string; next: number | null; error?: string };
      try {
        const ran = await runBackup(this.env, now, this.runs.queued());
        // The ledger follows a backup_now run's job: started, then ended (state.json keeps its end).
        this.runs.settle(ran, now);
        const copy = await this.copyStep(now);
        run = { step: ran.step, next: ran.next === null ? null : Math.min(ran.next, copy) };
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
