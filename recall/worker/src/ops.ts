/**
 * The named WorkerEntrypoint "Ops" (contracts/ops-v1, ../../docs/design.md §9): status() for the dashboard "home",
 * reached only through its service binding (no public route). It forwards to RecallState, which writes the answer with
 * the wire codec (ops-status.ts). recall has no guard: setGuard always rejects with `invalid_input`, as Fleet's does.
 * With capability `op_catalog` the same entrypoint answers ops.catalog.v1 (proto/ops/catalog/v1; wire JSON in and
 * out): runOp and getOpRun, read strictly here before RecallState is reached and answered by its run ledger
 * (ops-catalog.ts), which runs archive_sync_now.
 */
import { WorkerEntrypoint } from 'cloudflare:workers';
import type * as catalog from '@ziyixi/proto/ops/catalog/v1/op_catalog_wire';
import type * as wire from '@ziyixi/proto/ops/v1/ops_wire';
import { RECALL_OBJECT, type Env } from './env.ts';
import { OP_CATALOG_ERROR_CODES, opsCall, parseRunId, parseRunOpInput } from './ops-catalog.ts';

export class Ops extends WorkerEntrypoint<Env> implements catalog.OpCatalogService {
  private object() {
    return this.env.RECALL.get(this.env.RECALL.idFromName(RECALL_OBJECT));
  }

  async status(): Promise<wire.OpsStatus> {
    try {
      return await this.object().opsStatus();
    } catch {
      throw new Error('unavailable');
    }
  }

  setGuard(): never {
    throw new Error('invalid_input');
  }

  /** runOp(input): `invalid_input` for an input the contract refuses, `unavailable` when the object fails. */
  runOp(input: catalog.RunOpInput): Promise<catalog.OpRun> {
    return opsCall(async () => {
      parseRunOpInput(input);
      return await this.object().runOp(input);
    });
  }

  /** getOpRun(runId): the object's ledger only; `not_found` for a run this app has none of. */
  getOpRun(runId: string): Promise<catalog.OpRun> {
    return opsCall(async () => {
      const id = parseRunId(runId);
      const run = await this.object().getOpRun(id);
      if (run === null) throw new Error('not_found');
      return run;
    }, OP_CATALOG_ERROR_CODES);
  }
}
