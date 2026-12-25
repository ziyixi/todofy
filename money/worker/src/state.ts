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
import { stepAlarm } from '@ziyixi/worker-jobs';
import { objectApi, ownerApi } from '@ziyixi/worker-kit/owner-service';
import { backupHandlers, handlers, type ApiState } from './api.ts';
import { moneyBackup } from './backup.ts';
import type { Env } from './env.ts';
import {
  replaceAccountBalances,
  replaceAccountHoldings,
  replaceLedgerDays,
  replaceNetWorthDays,
  type FeedAnswer,
} from './feed.ts';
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
  /** Why the newest hand-over that was refused was; null when none was since the last accepted one. */
  readonly refusal: string | null;
}

export class MoneyState extends DurableObject<Env> {
  private readonly api: ApiState;
  /** Its one Alarm. */
  private readonly steps: ReturnType<typeof stepAlarm>;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const { storage } = ctx;
    const store = new Store(storage.sql);
    const backup = moneyBackup(storage, env.BACKUPS, env.BACKUP_COPIES);
    this.steps = stepAlarm(storage, backup);
    this.api = {
      store,
      transact: (fn) => storage.transactionSync(fn),
      backup,
      arm: this.steps.arm,
    };
    void ctx.blockConcurrencyWhile(async () => {
      store.migrate();
      await this.steps.start();
    });
  }

  override alarm(): Promise<void> {
    return this.steps.run();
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

  replaceAccountBalances(input: unknown): FeedAnswer<wire.ReplaceAccountBalancesResponse> {
    return this.handOver(replaceAccountBalances, input);
  }

  replaceAccountHoldings(input: unknown): FeedAnswer<wire.ReplaceAccountHoldingsResponse> {
    return this.handOver(replaceAccountHoldings, input);
  }

  report(): StateReport {
    const { store, backup } = this.api;
    return { feedTime: store.feedTime(), refusal: store.refusal()?.code ?? null, ...backup.report(Date.now()) };
  }

  override fetch(request: Request): Promise<Response> {
    return answer(request, this.api);
  }
}
