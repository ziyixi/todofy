/**
 * LinksBackup (../../docs/backup.md): the daily backup's clock, a SQLite Durable Object (binding BACKUP_ALARM, one
 * object `backup-v1`). Its Alarm takes the steps that are due (@ziyixi/backup-kit `backupHost`: the backup, its second
 * copy into Dropbox) and sets the next Alarm. There is no cron trigger. The object keeps the backup's state, the copy's
 * and the run ledger of ops.catalog.v1; nothing of the links.
 *
 * Every Alarm sets the next one, so once armed the backup depends on no other app. report(), which answers Ops.status()
 * at each of Home's ticks, brings back a lost one, and so does arm(), which the owner's first request under /_/ in each
 * isolate calls. Without the bucket (local dev) nothing is scheduled.
 */
import { DurableObject } from 'cloudflare:workers';
import { backupHost, type BackupHost, type BackupReport } from '@ziyixi/backup-kit/host';
import type { OpRunOutcome } from '@ziyixi/ops-kit';
import { linksBackup } from './backup.ts';
import type { Env } from './env.ts';
import { OPERATION_TABLE } from './ops-catalog.ts';

export const BACKUP_OBJECT = 'backup-v1';

export class LinksBackup extends DurableObject<Env> {
  private readonly backup: BackupHost;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.backup = backupHost(ctx.storage, {
      job: linksBackup(env.DB),
      bucket: env.BACKUPS,
      copies: env.BACKUP_COPIES,
      operations: OPERATION_TABLE,
    });
  }

  /** Sets the Alarm for the next step due, unless an earlier one is set. */
  async arm(): Promise<void> {
    const next = this.backup.due();
    const set = await this.ctx.storage.getAlarm();
    if (Number.isFinite(next) && (set === null || set > next))
      await this.ctx.storage.setAlarm(Math.max(next, Date.now()));
  }

  async report(): Promise<BackupReport> {
    await this.arm();
    return this.backup.report(Date.now());
  }

  /** ops.catalog.v1 runOp: the recorded run of its run_id, or a new one, refused or started, whose job runs at once. */
  async runOp(input: unknown): Promise<OpRunOutcome> {
    const run = this.backup.runOp(input, Date.now());
    await this.arm();
    return run;
  }

  /** ops.catalog.v1 getOpRun: the run's state, or not_found. */
  getOpRun(runId: string): OpRunOutcome {
    return this.backup.getOpRun(runId, Date.now());
  }

  override async alarm(): Promise<void> {
    await this.backup.step(Date.now());
    await this.arm();
  }
}

/** The one LinksBackup object, or null when it is not bound (local dev). */
export function backupObject(env: Env): DurableObjectStub<LinksBackup> | null {
  const namespace = env.BACKUP_ALARM;
  return namespace ? namespace.get(namespace.idFromName(BACKUP_OBJECT)) : null;
}
