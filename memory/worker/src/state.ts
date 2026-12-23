/**
 * MemoryState (../../docs/design.md): the single SQLite-backed Durable Object "memory-v1", which holds the memories. The
 * Worker checks every caller first and then makes one call here:
 *
 * - `fetch(request)`: the API (api.ts) and the backup's (common.backup.v1) through the shared transcoder;
 * - `report()`: when an assistant last read the memory and the backup's facts, for the Ops status.
 *
 * Its one Alarm takes the backup's next step. While it is not known whether the data has to be restored, every call but
 * the backup's own is refused with RESTORE_RUNNING: an assistant that reads an empty memory would believe it.
 */
import { DurableObject } from 'cloudflare:workers';
import { BackupService } from '@ziyixi/proto/common/backup/v1/backup_service_pb';
import { MemoryUiService } from '@ziyixi/proto/memory/ui/v1/memory_ui_service_pb';
import { alarmLate } from '@ziyixi/worker-jobs';
import { objectApi, ownerApi } from '@ziyixi/worker-kit/owner-service';
import { backupHandlers, handlers, type HandlerState } from './api.ts';
import { memoryBackup } from './backup.ts';
import type { Env } from './env.ts';
import { ALARM_RETRY_MS, ALARM_STEP_MS } from './limits.ts';
import type { StateReport } from './ops-status.ts';
import { API, memoryError } from './reasons.ts';
import { Store } from './store.ts';

const answer = objectApi<HandlerState>(
  API,
  ownerApi(BackupService, backupHandlers),
  ownerApi(MemoryUiService, handlers, {
    ready({ env, now }) {
      if (env.backup.expecting(now)) throw memoryError('RESTORE_RUNNING');
    },
  }),
);

export class MemoryState extends DurableObject<Env> {
  private readonly api: HandlerState;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const { storage } = ctx;
    const store = new Store(storage.sql);
    this.api = {
      store,
      transact: (fn) => storage.transactionSync(fn),
      backup: memoryBackup(storage, env.BACKUPS, env.BACKUP_COPIES),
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

  report(): StateReport {
    const { store, backup } = this.api;
    return { readDay: store.lastRead(), ...backup.report(Date.now()) };
  }

  override fetch(request: Request): Promise<Response> {
    return answer(request, this.api);
  }
}
