/**
 * FlowsState (../../docs/design.md): the single SQLite-backed Durable Object "flows-v1", holding every flow's pause and
 * poll state, runs, steps and idempotency receipts. One Alarm steps cleanup, polling, due runs and daily backups.
 */
import { DurableObject } from 'cloudflare:workers';
import type { StoreHost } from '@ziyixi/backup-kit/store';
import { BackupService } from '@ziyixi/proto/common/backup/v1/backup_service_pb';
import { FlowsUiService } from '@ziyixi/proto/flows/ui/v1/flows_ui_service_pb';
import { alarmLate } from '@ziyixi/worker-jobs';
import { limited } from '@ziyixi/worker-kit/dependency';
import { objectApi, ownerApi, type OwnerCall } from '@ziyixi/worker-kit/owner-service';
import { backupHandlers, handlers, type ApiState } from './api.ts';
import { flowsBackup } from './backup.ts';
import { nextWorkDue, PLANS, pollDueFlows, stepDueRuns, stuckFlows } from './engine.ts';
import type { Env } from './env.ts';
import { ALARM_RETRY_MS, ALARM_STEP_MS, BUCKET_WAIT_MS } from './limits.ts';
import type { StateReport } from './ops-status.ts';
import { API, flowsError } from './reasons.ts';
import { Store } from './store.ts';

const settled = {
  ready: ({ env, now }: OwnerCall<ApiState>) => {
    // What is written into an empty store would keep its own copy from coming back.
    if (env.backup.expecting(now)) throw flowsError('RESTORE_RUNNING');
  },
};

const answer = objectApi<ApiState>(
  API,
  ownerApi(BackupService, backupHandlers),
  ownerApi(FlowsUiService, handlers, settled),
);

export class FlowsState extends DurableObject<Env> {
  private readonly store: Store;
  private readonly backup: StoreHost;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.store = new Store(ctx.storage.sql);
    const backups = limited('R2', env.BACKUPS, BUCKET_WAIT_MS);
    this.backup = flowsBackup(ctx.storage, backups, env.BACKUP_COPIES);
    void ctx.blockConcurrencyWhile(async () => {
      if (await alarmLate(ctx.storage, this.due(Date.now()))) await this.arm(Date.now());
    });
  }

  private transact = <T>(fn: () => T): T => this.ctx.storage.transactionSync(fn);

  private workDue(now: number): number {
    return this.backup.expecting(now) ? Infinity : nextWorkDue(this.store, now);
  }

  private due(now: number): number {
    return Math.min(this.backup.due(now), this.workDue(now));
  }

  private async arm(notBefore: number): Promise<void> {
    const due = this.due(Date.now());
    if (Number.isFinite(due)) await this.ctx.storage.setAlarm(Math.max(due, notBefore));
    else await this.ctx.storage.deleteAlarm();
  }

  override async alarm(): Promise<void> {
    const now = Date.now();
    try {
      if (!this.backup.expecting(now)) {
        this.store.clean(now);
        await pollDueFlows(this.store, this.transact, this.env, now);
        await stepDueRuns(this.store, this.transact, this.env, now);
      }
      if (this.backup.due(now) <= now) await this.backup.step(now);
    } catch (error) {
      console.log(JSON.stringify({ alarm: { error: error instanceof Error ? error.name : 'unknown' } }));
      await this.ctx.storage.setAlarm(now + ALARM_RETRY_MS);
      return;
    }
    await this.arm(Date.now() + ALARM_STEP_MS);
  }

  report(): StateReport {
    const now = Date.now();
    return {
      flows: PLANS.length,
      activeRuns: this.store.totalActive(),
      failedRuns: this.store.failedCount(now),
      failures: this.store.failures(now),
      lastFailure: this.store.lastFailure(now),
      stuckFlows: stuckFlows(this.store, now),
      ...this.backup.report(now),
    };
  }

  override fetch(request: Request): Promise<Response> {
    return answer(request, {
      store: this.store,
      transact: this.transact,
      backup: this.backup,
      arm: () => this.arm(Date.now()),
    });
  }
}
