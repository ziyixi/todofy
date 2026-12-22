/**
 * ApiState (../../docs/design.md): the single SQLite-backed Durable Object "api-v1", which holds the programs, what each
 * one may do and what it did. The Worker makes these calls:
 *
 * - `admit(call)`, `settle(end)`: before and after a program's call to an app (call.ts), which itself never passes here;
 * - `grantOf(caller)`: what a program may do, for the documents it reads (programs.ts);
 * - `fetch(request)`: the owner API (api.ts) and the backup's (common.backup.v1), after Access, Origin and CSRF;
 * - `report()`: two numbers and the backup's facts, for the Ops status.
 *
 * Its one Alarm forgets old calls and answers and takes the backup's next step. While it is not known whether the data
 * has to be restored, every call but the backup's own is refused with RESTORE_RUNNING.
 */
import { DurableObject } from 'cloudflare:workers';
import { ApiUiService } from '@ziyixi/proto/api/ui/v1/api_ui_service_pb';
import { BackupService } from '@ziyixi/proto/common/backup/v1/backup_service_pb';
import { alarmLate } from '@ziyixi/worker-jobs';
import { objectApi, ownerApi } from '@ziyixi/worker-kit/owner-service';
import { backupHandlers, handlers, type HandlerState } from './api.ts';
import { apiBackup } from './backup.ts';
import type { Env } from './env.ts';
import type { StoredGrant } from './grants.ts';
import type { Caller } from './keys.ts';
import { Ledger, type Admission, type AskedCall, type Settlement } from './ledger.ts';
import { ALARM_RETRY_MS, ALARM_STEP_MS, DAY_MS } from './limits.ts';
import type { StateReport } from './ops-status.ts';
import { API, apiError } from './reasons.ts';
import { Store } from './store.ts';

const answer = objectApi<HandlerState>(
  API,
  ownerApi(BackupService, backupHandlers),
  ownerApi(ApiUiService, handlers, {
    ready({ env }) {
      if (env.backup.settling()) throw apiError('RESTORE_RUNNING');
    },
  }),
);

export class ApiState extends DurableObject<Env> {
  private readonly api: HandlerState;
  private readonly ledger: Ledger;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const { storage } = ctx;
    const store = new Store(storage.sql);
    this.ledger = new Ledger(store);
    this.api = {
      store,
      transact: (fn) => storage.transactionSync(fn),
      backup: apiBackup(storage, env.BACKUPS, env.BACKUP_COPIES),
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
    const now = Date.now();
    let next = ALARM_STEP_MS;
    try {
      this.api.store.clean(now);
      await this.api.backup.step(now);
    } catch (error) {
      // The bucket or Storage did not answer where a step has no retry of its own.
      console.log(JSON.stringify({ alarm: { error: error instanceof Error ? error.name : 'unknown' } }));
      next = ALARM_RETRY_MS;
    }
    await this.arm(Date.now() + next);
  }

  admit(call: AskedCall): Admission {
    if (this.api.backup.settling()) return { refused: 'RESTORE_RUNNING' };
    return this.api.transact(() => this.ledger.admit(call, Date.now()));
  }

  settle(settlement: Settlement): void {
    this.api.transact(() => {
      this.ledger.settle(settlement);
    });
  }

  grantOf(caller: Caller): StoredGrant | null {
    return this.ledger.grantOf(caller);
  }

  report(): StateReport {
    const { store, backup } = this.api;
    const now = Date.now();
    return { programs: store.programCount(), calls: store.callsSince(now - DAY_MS), ...backup.report(now) };
  }

  override fetch(request: Request): Promise<Response> {
    return answer(request, this.api);
  }
}
