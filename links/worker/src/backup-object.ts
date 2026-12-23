/**
 * LinksBackup (../../docs/backup.md): the daily backup's clock, a SQLite Durable Object (binding BACKUP_ALARM, one
 * object `backup-v1`). Its Alarm takes the steps that are due (@ziyixi/backup-kit `d1StoreHost`: the backup, its second
 * copy into Dropbox, and the restore of an empty database) and sets the next Alarm. There is no cron trigger. The object
 * keeps the backup's state, the copy's and the run ledger of ops.catalog.v1; nothing of the links.
 *
 * Every Alarm sets the next one, so once armed the backup depends on no other app. report(), which answers Ops.status()
 * at each of Home's ticks, brings back a lost one, and so does arm(), which the owner's first request under /_/ in each
 * isolate calls. Without the bucket (local dev) nothing is scheduled.
 */
import { DurableObject } from 'cloudflare:workers';
import { d1StoreHost, type D1StoreHost } from '@ziyixi/backup-kit/d1-store';
import type { StoreReport } from '@ziyixi/backup-kit/store';
import type { OpRunOutcome } from '@ziyixi/ops-kit';
import { LINKS_BACKUP, LINKS_RESTORE } from './backup.ts';
import type { Env } from './env.ts';
import { OPERATION_TABLE } from './ops-catalog.ts';

export class LinksBackup extends DurableObject<Env> {
  private readonly backup: D1StoreHost;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.backup = d1StoreHost(ctx.storage, {
      db: env.DB,
      backup: LINKS_BACKUP,
      restore: LINKS_RESTORE,
      bucket: env.BACKUPS,
      copies: env.BACKUP_COPIES,
      operations: OPERATION_TABLE,
    });
  }

  /** Sets the Alarm for the next step due, unless an earlier one is set. */
  async arm(): Promise<void> {
    const next = this.backup.due(Date.now());
    const set = await this.ctx.storage.getAlarm();
    if (Number.isFinite(next) && (set === null || set > next))
      await this.ctx.storage.setAlarm(Math.max(next, Date.now()));
  }

  /** Whether the links may be read and changed: not before an empty database has its backup back (gate.ts). */
  async serves(): Promise<boolean> {
    const open = await this.backup.serves(Date.now());
    await this.arm();
    return open;
  }

  async report(): Promise<StoreReport> {
    // A database that does not answer is the status's own finding (ops.ts).
    await this.serves().catch(() => this.arm());
    return this.backup.report(Date.now());
  }

  /** ops.catalog.v1 runOp: the recorded run of its run_id, or a new one, refused or started, whose job runs at once. */
  async runOp(input: unknown): Promise<OpRunOutcome> {
    // Whether the database has rows decides: an empty one is not backed up.
    await this.backup.serves(Date.now()).catch(() => false);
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
