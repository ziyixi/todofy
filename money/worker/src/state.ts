/**
 * MoneyState (../../docs/design.md): the single SQLite-backed Durable Object "money-v1", which holds the ledger. The
 * Worker checks every caller first and then makes one call here:
 *
 * - `replaceLedgerDays(input)`, `replaceNetWorthDays(input)`: the assistant's hand-overs (feed.ts), from the LedgerFeed
 *   entrypoint;
 * - `fetch(request)`: the owner API (api.ts) and the backup's (common.backup.v1) through the shared transcoder, after
 *   Access, Origin and CSRF;
 * - `report()`: when the last hand-over was accepted and the backup's facts, for the Ops status.
 *
 * Its one Alarm runs the backup's steps (backup.ts) and asks for no data. While it is not known whether the ledger has to
 * be restored, a hand-over is refused as `unavailable` and the owner API answers RESTORE_RUNNING, but for the backup's own
 * calls. A hand-over also waits while Storage has no Dropbox to look in: it comes again the next day, and before that it
 * would be the ledger that keeps the old one from coming back.
 */
import { DurableObject } from 'cloudflare:workers';
import type { StoreReport } from '@ziyixi/backup-kit/store';
import { BackupService } from '@ziyixi/proto/common/backup/v1/backup_service_pb';
import type * as wire from '@ziyixi/proto/money/feed/v1/ledger_feed_wire';
import { MoneyUiService } from '@ziyixi/proto/money/ui/v1/money_ui_service_pb';
import { alarmLate } from '@ziyixi/worker-jobs';
import { objectApi, ownerApi } from '@ziyixi/worker-kit/owner-service';
import { backupHandlers, handlers, type ApiState } from './api.ts';
import { moneyBackup } from './backup.ts';
import type { Env } from './env.ts';
import { replaceLedgerDays, replaceNetWorthDays, type FeedAnswer } from './feed.ts';
import { ALARM_RETRY_MS, ALARM_STEP_MS } from './limits.ts';
import { API, moneyError } from './reasons.ts';
import { Store } from './store.ts';

const answer = objectApi<ApiState>(
  API,
  ownerApi(BackupService, backupHandlers),
  ownerApi(MoneyUiService, handlers, {
    ready: ({ env }) => {
      if (env.backup.settling()) throw moneyError('RESTORE_RUNNING');
    },
  }),
);

/** What the Ops status reads (ops-status.ts). */
export interface StateReport extends StoreReport {
  readonly feedTime: number | null;
}

export class MoneyState extends DurableObject<Env> {
  private readonly api: ApiState;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const { storage } = ctx;
    const store = new Store(storage.sql);
    this.api = {
      store,
      transact: (fn) => storage.transactionSync(fn),
      backup: moneyBackup(storage, env.BACKUPS, env.BACKUP_COPIES),
      arm: () => this.arm(Date.now()),
    };
    void ctx.blockConcurrencyWhile(async () => {
      store.migrate();
      // The first Alarm, one that was lost, and one set before a release that moved the next step forward.
      if (await alarmLate(storage, this.api.backup.due(Date.now()))) await this.arm(Date.now());
    });
  }

  /** Sets the Alarm for the backup's next step, never before `earliest`; none when nothing is due. */
  private async arm(earliest: number): Promise<void> {
    const due = this.api.backup.due(Date.now());
    await (due === Infinity ? this.ctx.storage.deleteAlarm() : this.ctx.storage.setAlarm(Math.max(due, earliest)));
  }

  override async alarm(): Promise<void> {
    let next = ALARM_STEP_MS;
    try {
      await this.api.backup.step(Date.now());
    } catch (error) {
      // The bucket or Storage did not answer where a step has no retry of its own.
      console.log(JSON.stringify({ alarm: { error: error instanceof Error ? error.name : 'unknown' } }));
      next = ALARM_RETRY_MS;
    }
    await this.arm(Date.now() + next);
  }

  private handOver<T>(
    take: (store: Store, input: unknown, now: number) => FeedAnswer<T>,
    input: unknown,
  ): FeedAnswer<T> {
    const now = Date.now();
    if (this.api.backup.expecting(now)) return { refused: 'unavailable' };
    return this.api.transact(() => take(this.api.store, input, now));
  }

  replaceLedgerDays(input: unknown): FeedAnswer<wire.ReplaceLedgerDaysResponse> {
    return this.handOver(replaceLedgerDays, input);
  }

  replaceNetWorthDays(input: unknown): FeedAnswer<wire.ReplaceNetWorthDaysResponse> {
    return this.handOver(replaceNetWorthDays, input);
  }

  report(): StateReport {
    return { feedTime: this.api.store.feedTime(), ...this.api.backup.report(Date.now()) };
  }

  override fetch(request: Request): Promise<Response> {
    return answer(request, this.api);
  }
}
