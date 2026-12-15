/** contracts/ops-v1 (proto/ops/v1/ops.proto): the named entrypoint `Ops` that Home reaches through a service binding
 * (`service = "storage"`, `entrypoint = "Ops"`). No public route leads here: only a Worker deployed in the same Cloudflare
 * account can bind it, and only Home does (its `STORAGE` binding). Its methods are the generated OpsService of
 * ops_wire.ts and, with capability `op_catalog`, OpCatalogService of op_catalog_wire.ts (proto/ops/catalog/v1; wire JSON
 * in and out). StorageState answers each (state.ts): the status from its own facts (ops-status.ts) and the runs from its
 * ledger (op-runs.ts). Storage has no deferrable background work: setGuard is refused. */
import { WorkerEntrypoint } from 'cloudflare:workers';
import { OP_CATALOG_ERROR_CODES, opsCall } from '@ziyixi/ops-kit';
import type * as wire from '@ziyixi/proto/ops/v1/ops_wire';
import type * as catalog from '@ziyixi/proto/ops/catalog/v1/op_catalog_wire';
import { STATE_NAME, type Env } from './env.ts';
import { parseRunId, parseRunOpInput } from './op-runs.ts';
import { buildOpsStatus } from './ops-status.ts';
import type { StorageState } from './state.ts';

function state(env: Env): DurableObjectStub<StorageState> {
  const namespace = env.STORAGE as DurableObjectNamespace<StorageState>;
  return namespace.get(namespace.idFromName(STATE_NAME));
}

export class Ops extends WorkerEntrypoint<Env> implements wire.OpsService, catalog.OpCatalogService {
  async status(): Promise<wire.OpsStatus> {
    try {
      return await state(this.env).opsStatus();
    } catch {
      return buildOpsStatus();
    }
  }
  setGuard(): Promise<wire.GuardState> {
    return Promise.reject(new Error('invalid_input'));
  }
  runOp(input: catalog.RunOpInput): Promise<catalog.OpRun> {
    return opsCall(async () => {
      parseRunOpInput(input);
      return await state(this.env).runOp(input);
    });
  }
  getOpRun(runId: string): Promise<catalog.OpRun> {
    return opsCall(async () => {
      const run = await state(this.env).getOpRun(parseRunId(runId));
      if (run === null) throw new Error('not_found');
      return run;
    }, OP_CATALOG_ERROR_CODES);
  }
}
