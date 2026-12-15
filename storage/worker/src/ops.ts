/** contracts/ops-v1 (proto/ops/v1/ops.proto): the named entrypoint `Ops` that Home reaches through a service binding
 * (`service = "storage"`, `entrypoint = "Ops"`). No public route leads here: only a Worker deployed in the same Cloudflare
 * account can bind it, and only Home does (its `STORAGE` binding). Its methods are the generated OpsService of
 * ops_wire.ts and, with capability `op_catalog`, OpCatalogService of op_catalog_wire.ts (proto/ops/catalog/v1; wire JSON
 * in and out). StorageState answers each (state.ts): the status from its own facts (ops-status.ts) and the runs from its
 * ledger (op-runs.ts). Storage has no deferrable background work: setGuard is refused. */
import { WorkerEntrypoint } from 'cloudflare:workers';
import { ErrorCode, ErrorCodeSchema } from '@ziyixi/proto/ops/v1/ops_pb';
import type * as wire from '@ziyixi/proto/ops/v1/ops_wire';
import type * as catalog from '@ziyixi/proto/ops/catalog/v1/op_catalog_wire';
import { wireEnum } from '@ziyixi/proto/wire-json';
import { STATE_NAME, type Env } from './env.ts';
import { parseRunId, parseRunOpInput } from './op-runs.ts';
import { buildOpsStatus } from './ops-status.ts';
import type { StorageState } from './state.ts';

const ERROR_CODES: readonly string[] = wireEnum(ErrorCodeSchema, ErrorCode).names;
/** ops.catalog.v1 rejects with ops-v1's codes, and getOpRun with `not_found` for a run this app has none of. */
export const OP_CATALOG_ERROR_CODES: readonly string[] = [...ERROR_CODES, 'not_found'];

/** Rejects only with one of `codes` (ops-v1's ErrorCodes by default); a bug or provider error is `unavailable`. */
export async function opsCall<T>(operation: () => Promise<T>, codes: readonly string[] = ERROR_CODES): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    const code = error instanceof Error && codes.includes(error.message) ? error.message : 'unavailable';
    // eslint-disable-next-line preserve-caught-error -- only the code crosses the binding; the cause may hold SQL or URLs
    throw new Error(code);
  }
}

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
