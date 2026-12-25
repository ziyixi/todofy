/**
 * TracesState (../../docs/storage.md): the single SQLite-backed Durable Object "traces-v1". The Worker checks an
 * export's token and reads it first, then makes one call here; Home's questions come through the TracesApi entrypoint.
 *
 * Its one Alarm takes one step at a time: the restore of its own index first, then the archive of a closed day, then
 * the index's backup and its second copy. Exports are taken all the while, a restore included: they only ever touch
 * the current day, which no backup holds.
 */
import { DurableObject } from 'cloudflare:workers';
import type { StoreHost, StoreReport } from '@ziyixi/backup-kit/store';
import type * as wire from '@ziyixi/proto/traces/query/v2/traces_query_service_wire';
import { alarmLate } from '@ziyixi/worker-jobs';
import { limited } from '@ziyixi/worker-kit/dependency';
import { Archive } from './archive.ts';
import { indexBackup } from './backup.ts';
import type { Env } from './env.ts';
import { countRequests, getWork, listRequests, type Answer } from './query.ts';
import type { Chunk } from './rows.ts';
import { Store } from './store.ts';

/** The Alarm's steps come at least this far apart. */
const ALARM_STEP_MS = 1000;
/**
 * How long one call of the bucket is waited for. One that never answers would hold the Alarm, and with it every archive
 * and backup, until the platform ends it 15 minutes later; a step that failed is tried again.
 */
const BUCKET_WAIT_MS = 30_000;
const RECEIVED_KEY = 'received_at';

/** What the Ops status reads (ops-status.ts). */
export interface StateReport extends StoreReport {
  /** When the last export arrived (ms), or null before the first. */
  readonly receivedAt: number | null;
  readonly requests: number;
  readonly failed: number;
  readonly archivedDays: number;
  /** How many days a closed day has waited for the archive. */
  readonly lateDays: number;
  /** Why the archive's last step failed; null after one that went through. */
  readonly archiveFailure: string | null;
}

export class TracesState extends DurableObject<Env> {
  private readonly store: Store;
  private readonly archive: Archive;
  private readonly backup: StoreHost;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.store = new Store(ctx.storage);
    const bucket = env.BACKUPS && limited('R2', env.BACKUPS, BUCKET_WAIT_MS);
    this.archive = new Archive(ctx.storage, bucket, this.store);
    this.backup = indexBackup(ctx.storage, bucket, env.BACKUP_COPIES);
    void ctx.blockConcurrencyWhile(async () => {
      this.store.migrate();
      // The first Alarm, one that was lost, and one set before a release that moved the next step forward.
      if (await alarmLate(ctx.storage, this.due())) await this.arm(Date.now());
    });
  }

  /**
   * When the archive may take its step: never before it is known whether the index has to be restored, which a first
   * archived day would prevent. The days wait here meanwhile.
   */
  private archiveDue(now: number): number {
    return this.backup.expecting(now) ? Infinity : this.archive.due(now);
  }

  /** When the next step is due; Infinity when none is. */
  private due(): number {
    const now = Date.now();
    return Math.min(this.backup.due(now), this.archiveDue(now));
  }

  /** Sets the Alarm for the next step, never before `notBefore`; none when nothing is due. */
  private async arm(notBefore: number): Promise<void> {
    const due = this.due();
    if (Number.isFinite(due)) await this.ctx.storage.setAlarm(Math.max(due, notBefore));
    else await this.ctx.storage.deleteAlarm();
  }

  override async alarm(): Promise<void> {
    const now = Date.now();
    try {
      if (this.archiveDue(now) <= now) await this.archive.step(now);
      else await this.backup.step(now);
    } catch (error) {
      // R2 or Storage did not answer where a step has no retry of its own.
      console.log(JSON.stringify({ alarm: { error: error instanceof Error ? error.name : 'unknown' } }));
      await this.ctx.storage.setAlarm(now + 60 * ALARM_STEP_MS);
      return;
    }
    await this.arm(Date.now() + ALARM_STEP_MS);
  }

  receive(chunks: readonly Chunk[]): void {
    const now = Date.now();
    this.store.receive(chunks, now);
    this.ctx.storage.kv.put(RECEIVED_KEY, now);
  }

  countRequests(input: unknown): Answer<wire.CountRequestsResponse> {
    return countRequests(this.store, input, Date.now());
  }

  listRequests(input: unknown): Promise<Answer<wire.ListRequestsResponse>> {
    return listRequests(this.store, this.archive, input, Date.now());
  }

  getWork(input: unknown): Promise<Answer<wire.GetWorkResponse>> {
    return getWork(this.store, this.archive, input, Date.now());
  }

  report(): StateReport {
    const now = Date.now();
    return {
      receivedAt: this.ctx.storage.kv.get<number>(RECEIVED_KEY) ?? null,
      ...this.store.recent(now),
      archivedDays: this.store.archivedDays().length,
      lateDays: this.archive.lateDays(now),
      archiveFailure: this.archive.failure(),
      ...this.backup.report(now),
    };
  }
}
