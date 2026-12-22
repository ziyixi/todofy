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
import { HttpTranscoder } from '@ziyixi/proto/http-transcoder';
import { BackupService } from '@ziyixi/proto/common/backup/v1/backup_service_pb';
import type * as wire from '@ziyixi/proto/money/feed/v1/ledger_feed_wire';
import { MoneyUiService } from '@ziyixi/proto/money/ui/v1/money_ui_service_pb';
import { RpcError } from '@ziyixi/proto/rpc-status';
import { ownerResponse } from '@ziyixi/worker-kit/status';
import { backupHandlers, handlers, type ApiContext } from './api.ts';
import { LedgerBackup, type BackupReport } from './backup.ts';
import { REQUEST_ID_HEADER, type Env } from './env.ts';
import { replaceLedgerDays, replaceNetWorthDays, type FeedAnswer } from './feed.ts';
import { ALARM_STEP_MS, MAX_BODY_BYTES } from './limits.ts';
import { API_DOMAIN, errorResponse, localize, moneyError, REASONS } from './reasons.ts';
import { Store } from './store.ts';

/** The transcoder's authorize hook: nothing left to check, only http.ts reaches this object's fetch handler. */
function authorize(): void {
  // Checked by http.ts before forwarding.
}

const OPTIONS = {
  domain: API_DOMAIN,
  maxBodyBytes: MAX_BODY_BYTES,
  authorize,
  localize,
  onUnexpected: () => new RpcError(REASONS.INTERNAL.code, 'INTERNAL', REASONS.INTERNAL.message),
};
const api = new HttpTranscoder(MoneyUiService, handlers, OPTIONS);
/** The shared backup methods, on the same host and gates. */
const backupApi = new HttpTranscoder(BackupService, backupHandlers, OPTIONS);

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
      // The first Alarm, and one that was lost: a running object always has its next one set.
      if ((await ctx.storage.getAlarm()) === null) await this.arm(Date.now());
    });
  }

  private transact = <T>(fn: () => T): T => this.ctx.storage.transactionSync(fn);

  /** Sets the Alarm for the backup's next step, never before `notBefore`; none when nothing is due. */
  private async arm(notBefore: number): Promise<void> {
    const due = this.backup.due(Date.now());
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
    return { feedTime: this.store.feedTime(), ...this.backup.report() };
  }

  override async fetch(request: Request): Promise<Response> {
    const requestId = request.headers.get(REQUEST_ID_HEADER) ?? '';
    const ctx: ApiContext = {
      store: this.store,
      now: Date.now(),
      transact: this.transact,
      backup: this.backup,
      restoreStarted: () => this.arm(Date.now()),
    };
    let result = await backupApi.handle(request, ctx, requestId);
    if (result === null) {
      if (this.backup.restoring())
        return errorResponse(moneyError('RESTORE_RUNNING'), requestId, request.method === 'HEAD');
      result = await api.handle(request, ctx, requestId);
    }
    return ownerResponse(result, { errorResponse }, REASONS.NOT_FOUND, requestId, request.method === 'HEAD');
  }
}
