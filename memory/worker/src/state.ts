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
import { stepAlarm } from '@ziyixi/worker-jobs';
import { objectApi, ownerApi } from '@ziyixi/worker-kit/owner-service';
import { backupHandlers, handlers, type HandlerState } from './api.ts';
import { memoryBackup } from './backup.ts';
import type { Env } from './env.ts';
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
  /** Its one Alarm. */
  private readonly steps: ReturnType<typeof stepAlarm>;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const { storage } = ctx;
    const store = new Store(storage.sql);
    const backup = memoryBackup(storage, env.BACKUPS, env.BACKUP_COPIES);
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

  report(): StateReport {
    const { store, backup } = this.api;
    return { readDay: store.lastRead(), ...backup.report(Date.now()) };
  }

  override fetch(request: Request): Promise<Response> {
    return answer(request, this.api);
  }
}
