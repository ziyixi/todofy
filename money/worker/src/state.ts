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
 * Its one Alarm runs the backup's steps (backup.ts) and asks for no data. While a restore is unfinished, a hand-over is
 * refused as `unavailable` and the owner API answers RESTORE_RUNNING, but for the backup's status and the restore.
 */
import { DurableObject } from 'cloudflare:workers';
import { BackupService } from '@ziyixi/proto/common/backup/v1/backup_service_pb';
import type * as wire from '@ziyixi/proto/money/feed/v1/ledger_feed_wire';
import { MoneyUiService } from '@ziyixi/proto/money/ui/v1/money_ui_service_pb';
import { alarmLate } from '@ziyixi/worker-jobs';
import { objectApi, ownerApi } from '@ziyixi/worker-kit/owner-service';
import { backupHandlers, handlers, type ApiState } from './api.ts';
import { LedgerBackup, type BackupReport } from './backup.ts';
import type { Env } from './env.ts';
import { replaceLedgerDays, replaceNetWorthDays, type FeedAnswer } from './feed.ts';
import { ALARM_STEP_MS } from './limits.ts';
import { API, moneyError } from './reasons.ts';
import { Store } from './store.ts';

const answer = objectApi<ApiState>(
  API,
  ownerApi(BackupService, backupHandlers),
  ownerApi(MoneyUiService, handlers, {
    ready: ({ env }) => {
      if (env.backup.restoring()) throw moneyError('RESTORE_RUNNING');
    },
  }),
);

/** What the Ops status reads (ops-status.ts). */
export interface StateReport extends BackupReport {
  readonly feedTime: number | null;
}

export class MoneyState extends DurableObject<Env> {
  private readonly store: Store;
  private readonly backup: LedgerBackup;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.store = new Store(ctx.storage.sql);
    this.backup = new LedgerBackup(ctx.storage, env.BACKUPS, env.BACKUP_COPIES);
    void ctx.blockConcurrencyWhile(async () => {
      this.store.migrate();
      // The first Alarm, one that was lost, and one set before a release that moved the next step forward.
      if (await alarmLate(ctx.storage, this.due())) await this.arm(Date.now());
    });
  }

  private transact = <T>(fn: () => T): T => this.ctx.storage.transactionSync(fn);

  /** When the backup's next step is due; Infinity when none is. */
  private due(): number {
    return this.backup.due(Date.now());
  }

  /** Sets the Alarm for the backup's next step, never before `notBefore`; none when nothing is due. */
  private async arm(notBefore: number): Promise<void> {
    const due = this.due();
    if (Number.isFinite(due)) await this.ctx.storage.setAlarm(Math.max(due, notBefore));
    else await this.ctx.storage.deleteAlarm();
  }

  override async alarm(): Promise<void> {
    await this.backup.step(Date.now());
    await this.arm(Date.now() + ALARM_STEP_MS);
  }

  replaceLedgerDays(input: unknown): FeedAnswer<wire.ReplaceLedgerDaysResponse> {
    if (this.backup.restoring()) return { refused: 'unavailable' };
    return this.transact(() => replaceLedgerDays(this.store, input, Date.now()));
  }

  replaceNetWorthDays(input: unknown): FeedAnswer<wire.ReplaceNetWorthDaysResponse> {
    if (this.backup.restoring()) return { refused: 'unavailable' };
    return this.transact(() => replaceNetWorthDays(this.store, input, Date.now()));
  }

  report(): StateReport {
    return { feedTime: this.store.feedTime(), ...this.backup.report(Date.now()) };
  }

  override fetch(request: Request): Promise<Response> {
    return answer(request, {
      store: this.store,
      transact: this.transact,
      backup: this.backup,
      restoreStarted: () => this.arm(Date.now()),
    });
  }
}
