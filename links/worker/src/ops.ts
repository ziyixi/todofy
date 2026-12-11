/**
 * Ops (contracts/ops-v1): Home's view of the links app through its service binding, never a public route.
 * One D1 read of at most one row shows the database answers, and state.json gives the daily backup's facts
 * (ops-status.ts builds the answer); each call also arms the backup's Alarm (backup-alarm.ts). There is no guard:
 * setGuard refuses, as for the other unguarded apps. With capability `op_catalog` the same entrypoint answers
 * ops.catalog.v1 (proto/ops/catalog/v1; wire JSON in and out): runOp and getOpRun, read strictly here and answered by
 * the LinksBackup object's run ledger (ops-catalog.ts), which runs backup_now.
 */
import { WorkerEntrypoint } from 'cloudflare:workers';
import type * as catalog from '@ziyixi/proto/ops/catalog/v1/op_catalog_wire';
import type * as wire from '@ziyixi/proto/ops/v1/ops_wire';
import { armBackup, backupObject } from './backup-alarm.ts';
import { backupFacts } from './backup-runner.ts';
import { type Env, publicHost } from './env.ts';
import { OP_CATALOG_ERROR_CODES, opsCall, opsError, parseRunId, parseRunOpInput } from './ops-catalog.ts';
import { linksStatus } from './ops-status.ts';

export class Ops extends WorkerEntrypoint<Env> implements wire.OpsService, catalog.OpCatalogService {
  async status(): Promise<wire.OpsStatus> {
    const now = Date.now();
    // The bucket not answering is a failed backup (backupFacts); D1 not answering is the app down.
    const [backup, database] = await Promise.all([
      backupFacts(this.env),
      this.env.DB.prepare('SELECT key FROM links LIMIT 1')
        .all()
        .then(
          () => true,
          () => false,
        ),
    ]);
    // Arms the backup's Alarm (a lost one comes back at Home's next tick), at once while there is no backup state yet.
    // Not arming leaves the answer as it is: the next call tries again.
    await armBackup(this.env, backup?.status === 'never').catch(() => undefined);
    // The backup's second copy (second-copy.ts), only with its binding: an object that does not answer reports none.
    const copy = this.env.BACKUP_COPIES
      ? ((await backupObject(this.env)
          ?.secondCopy()
          .catch(() => null)) ?? null)
      : null;
    return linksStatus({ now, host: publicHost(this.env), database, backup, copy });
  }

  setGuard(): Promise<wire.GuardState> {
    return Promise.reject(new Error('invalid_input'));
  }

  /** runOp(input): read strictly before the object is reached; no D1 statement, at most one read of state.json. */
  runOp(input: catalog.RunOpInput): Promise<catalog.OpRun> {
    return opsCall(async () => {
      parseRunOpInput(input);
      const object = backupObject(this.env);
      if (!object) return opsError('unavailable');
      return await object.runOp(input);
    });
  }

  /** getOpRun(runId): the object's ledger only; `not_found` for a run this app has none of. */
  getOpRun(runId: string): Promise<catalog.OpRun> {
    return opsCall(async () => {
      const id = parseRunId(runId);
      const object = backupObject(this.env);
      if (!object) return opsError('unavailable');
      const run = await object.getOpRun(id);
      if (run === null) throw new Error('not_found');
      return run;
    }, OP_CATALOG_ERROR_CODES);
  }
}
