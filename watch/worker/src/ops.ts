/**
 * The named WorkerEntrypoint "Ops" (contracts/ops-v1, ../../docs/design.md §7): status() and setGuard() for the
 * dashboard "home", reached only through its service binding (no public route); its methods are the generated
 * OpsService of proto/ops/v1 (ops_wire.ts) and, with capability `op_catalog`, OpCatalogService of
 * proto/ops/catalog/v1 (op_catalog_wire.ts): runOp() and getOpRun(), whose runs WatchState keeps (op-runs.ts). Each
 * forwards to WatchState, which reads the input strictly and writes every answer with the wire codec (ops-status.ts,
 * op-runs.ts); runOp's and getOpRun's input is read strictly here too, before the object is reached (@ziyixi/ops-kit
 * `answerOutcome`). A method rejects only with `new Error(code)`: code in invalid_input / unavailable, and not_found for
 * a run getOpRun does not know.
 */
import { WorkerEntrypoint } from 'cloudflare:workers';
import type * as catalog from '@ziyixi/proto/ops/catalog/v1/op_catalog_wire';
import type * as wire from '@ziyixi/proto/ops/v1/ops_wire';
import { answerOutcome } from '@ziyixi/ops-kit';
import { WATCH_OBJECT, type Env } from './env.ts';
import { parseRunId, parseRunOpInput } from './op-runs.ts';
import type { WatchState } from './state.ts';

export class Ops extends WorkerEntrypoint<Env> implements wire.OpsService, catalog.OpCatalogService {
  private watch(): DurableObjectStub<WatchState> {
    return this.env.WATCH.get(this.env.WATCH.idFromName(WATCH_OBJECT));
  }

  async status(): Promise<wire.OpsStatus> {
    try {
      return await this.watch().opsStatus();
    } catch {
      throw new Error('unavailable');
    }
  }

  async setGuard(input: wire.SetGuardInput): Promise<wire.GuardState> {
    let result: { ok: wire.GuardState } | { error: 'invalid_input' };
    try {
      result = await this.watch().opsSetGuard(input);
    } catch {
      throw new Error('unavailable');
    }
    if ('error' in result) throw new Error(result.error);
    return result.ok;
  }

  runOp(input: catalog.RunOpInput): Promise<catalog.OpRun> {
    return answerOutcome(
      () => parseRunOpInput(input),
      async () => await this.watch().opsRunOp(input),
    );
  }

  getOpRun(runId: string): Promise<catalog.OpRun> {
    return answerOutcome(
      () => parseRunId(runId),
      async () => await this.watch().opsGetOpRun(runId),
    );
  }
}
