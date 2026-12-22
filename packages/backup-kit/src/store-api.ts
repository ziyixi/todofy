/**
 * The owner's view of a store that restores itself (store.ts), as the handlers of the shared BackupService
 * (common.backup.v1): what the backup says of itself, and the restore into an empty store.
 *
 *   ownerApi(BackupService, storeBackupHandlers(demoError))
 */
import { BackupStatusSchema } from '@ziyixi/proto/common/backup/v1/backup_pb';
import type { BackupService } from '@ziyixi/proto/common/backup/v1/backup_service_pb';
import type { ServiceHandlers, ShapeOf } from '@ziyixi/proto/http-transcoder';
import { fromWire } from '@ziyixi/proto/wire-json';
import { RESTORE_REFUSALS, type RestoreReason } from './status.ts';
import type { StoreHost } from './store.ts';

/** What the app's object gives its handlers, as far as these ask for it. */
export interface BackupCall {
  readonly env: {
    readonly backup: StoreHost;
    /** Sets the Alarm for the restore a call started. */
    readonly arm: () => Promise<void>;
  };
  readonly now: number;
}

const message = ({ env, now }: BackupCall) => fromWire(BackupStatusSchema, env.backup.status(now)).message;

/** `refusal` is the app's own error of a reason. The route names the one status there is, so no name is checked. */
export function storeBackupHandlers(
  refusal: (reason: RestoreReason) => Error,
): ServiceHandlers<ShapeOf<typeof BackupService>, BackupCall> {
  return {
    getBackupStatus: (_request, call) => Promise.resolve(message(call)),

    async restoreBackup({ backup }, call) {
      const started = await call.env.backup.start(backup, call.now);
      if (!started.ok) throw refusal(RESTORE_REFUSALS[started.code].reason);
      await call.env.arm();
      return message(call);
    },
  };
}
