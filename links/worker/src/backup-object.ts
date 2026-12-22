/**
 * LinksBackup (../../docs/backup.md): the daily backup's clock, a SQLite Durable Object (binding BACKUP_ALARM, one
 * object `backup-v1`). Its Alarm runs the backup's step that is due (backup.ts), then a step of the second copy into
 * Dropbox (second-copy.ts), never while a backup runs, and sets the next Alarm. There is no cron trigger. The object
 * keeps the backup's state, the copy's and the run ledger of ops.catalog.v1 (ops-catalog.ts); nothing of the links.
 *
 * Every Alarm sets the next one, so once armed the backup depends on no other app. facts(), which answers Ops.status()
 * at each of Home's ticks, brings back a lost one, and so does arm(), which the owner's first request under /_/ in each
 * isolate calls. Without the bucket (local dev) nothing is scheduled.
 */
import { DurableObject } from 'cloudflare:workers';
import type { CopyFacts, Newest } from '@ziyixi/backup-copy';
import type { BackupFacts, BackupJob } from '@ziyixi/backup-kit';
import { type OpLedger, type OpRunOutcome, readOutcome, runOutcome } from '@ziyixi/ops-kit';
import { linksBackup } from './backup.ts';
import type { Env } from './env.ts';
import { linksLedger } from './ops-catalog.ts';
import { runSecondCopy, secondCopyDue, secondCopyFacts } from './second-copy.ts';

export const BACKUP_OBJECT = 'backup-v1';

/** What Ops reports of the backup and its second copy; null without the bucket. */
export interface LinksBackupFacts {
  readonly backup: BackupFacts | null;
  readonly copy: CopyFacts | null;
}

export class LinksBackup extends DurableObject<Env> {
  private readonly backup: BackupJob;
  private readonly ledger: OpLedger;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.backup = linksBackup(env.DB);
    this.ledger = linksLedger(ctx.storage, {
      facts: () => this.backup.manualFacts(ctx.storage, env.BACKUPS),
      start: (runId, now) => {
        this.backup.startManual(ctx.storage, runId, now);
      },
      progress: (runId) => this.backup.manualProgress(ctx.storage, runId),
    });
  }

  /** The newest complete backup, which the second copy copies. */
  private newest(facts: BackupFacts | null): Newest | null {
    return facts?.last_backup_at ? { prefix: facts.last_key, backup_at: facts.last_backup_at } : null;
  }

  /** Sets the Alarm for the next step due, of the backup or the copy, unless an earlier one is set. */
  async arm(): Promise<void> {
    const now = Date.now();
    const { facts, due } = this.backup.backupStatus(this.ctx.storage, this.env.BACKUPS);
    const held = facts?.status === 'running';
    const next = Math.min(due, secondCopyDue(this.env, this.ctx.storage.kv, this.newest(facts), held));
    const set = await this.ctx.storage.getAlarm();
    if (Number.isFinite(next) && (set === null || set > next)) await this.ctx.storage.setAlarm(Math.max(next, now));
  }

  async facts(): Promise<LinksBackupFacts> {
    await this.arm();
    const { facts } = this.backup.backupStatus(this.ctx.storage, this.env.BACKUPS);
    return { backup: facts, copy: secondCopyFacts(this.env, this.ctx.storage.kv, this.newest(facts)) };
  }

  /** ops.catalog.v1 runOp: the recorded run of its run_id, or a new one, refused or started, whose job runs at once. */
  async runOp(input: unknown): Promise<OpRunOutcome> {
    const run = runOutcome(() => this.ledger.run(input, Date.now()));
    await this.arm();
    return run;
  }

  /** ops.catalog.v1 getOpRun: the run's state, or not_found. */
  getOpRun(runId: string): OpRunOutcome {
    return readOutcome(runId, (id) => this.ledger.read(id, Date.now()));
  }

  override async alarm(): Promise<void> {
    const now = Date.now();
    await this.backup.runBackup(this.ctx.storage, this.env.BACKUPS, now, (end) => {
      this.ledger.finish(end, now);
    });
    const { facts } = this.backup.backupStatus(this.ctx.storage, this.env.BACKUPS);
    await runSecondCopy(this.env, this.ctx.storage.kv, this.newest(facts), now, facts?.status === 'running');
    await this.arm();
  }
}

/** The one LinksBackup object, or null when it is not bound (local dev). */
export function backupObject(env: Env): DurableObjectStub<LinksBackup> | null {
  const namespace = env.BACKUP_ALARM;
  return namespace ? namespace.get(namespace.idFromName(BACKUP_OBJECT)) : null;
}
