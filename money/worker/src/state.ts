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
import { addDays } from './days.ts';
import type { Env } from './env.ts';
import {
  replaceAccountBalances,
  replaceAccountHoldings,
  replaceLedgerDays,
  replaceNetWorthDays,
  type FeedAnswer,
} from './feed.ts';
import { STALE_ACCOUNT_LOOKBACK_DAYS } from './limits.ts';
import { API, moneyError } from './reasons.ts';
import { detectStaleAccounts, type StaleAccountSummary } from './stale-accounts.ts';
import { type Refusal, Store } from './store.ts';

const answer = objectApi<ApiState>(
  API,
  ownerApi(BackupService, backupHandlers),
  ownerApi(MoneyUiService, handlers, {
    ready: ({ env }) => {
      if (env.backup.settling()) throw moneyError('RESTORE_RUNNING');
    },
  }),
);

/** What the Ops status reads (ops-status.ts): aggregate counts/days only, never account names or amounts. */
export interface StateReport extends StoreReport {
  readonly feedTime: number | null;
  /** The newest hand-over that was refused; null when none was since the last accepted one. */
  readonly refusal: Pick<Refusal, 'at' | 'code'> | null;
  /** How many historically active non-zero accounts have had unchanged balances for >= 20 days. */
  readonly staleAccounts: number;
  /** Longest unchanged streak (in calendar days) among stale accounts; 0 when none are stale. */
  readonly oldestStaleDays: number;
}

export class MoneyState extends DurableObject<Env> {
  private readonly api: ApiState;
  /** Its one Alarm. */
  private readonly steps: ReturnType<typeof stepAlarm>;
  /** In-memory cache of detected stale accounts, invalidated on balance writes and alarm/restore steps. */
  private staleCache: { readonly day: string | null; readonly items: readonly StaleAccountSummary[] } | null = null;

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
      staleAccounts: () => this.staleAccounts(),
      onBalancesChanged: () => {
        this.staleCache = null;
      },
    };
    void ctx.blockConcurrencyWhile(async () => {
      store.migrate();
      await this.steps.start();
    });
  }

  private staleAccounts(): readonly StaleAccountSummary[] {
    const latestDay = this.api.store.latestBalanceDay();
    if (this.staleCache !== null && this.staleCache.day === latestDay) return this.staleCache.items;
    const items =
      latestDay === null
        ? []
        : detectStaleAccounts(
            this.api.store.recentAccountBalances(addDays(latestDay, -STALE_ACCOUNT_LOOKBACK_DAYS)),
            latestDay,
          );
    this.staleCache = { day: latestDay, items };
    return items;
  }

  override async alarm(): Promise<void> {
    try {
      await this.steps.run();
    } finally {
      this.staleCache = null;
    }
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
    const answer = this.handOver(replaceAccountBalances, input);
    if ('ok' in answer) this.staleCache = null;
    return answer;
  }

  replaceAccountHoldings(input: unknown): FeedAnswer<wire.ReplaceAccountHoldingsResponse> {
    return this.handOver(replaceAccountHoldings, input);
  }

  report(): StateReport {
    const { store, backup } = this.api;
    const report = backup.report(Date.now());
    const stale = report.restoring ? [] : this.staleAccounts();
    return {
      feedTime: store.feedTime(),
      refusal: store.refusal(),
      staleAccounts: stale.length,
      oldestStaleDays: stale[0]?.unchangedDays ?? 0,
      ...report,
    };
  }

  override fetch(request: Request): Promise<Response> {
    return answer(request, this.api);
  }
}
