/**
 * The named WorkerEntrypoint "Ops" (contracts/ops-v1, ../../docs/design.md §7): status() and setGuard() for the
 * dashboard "home", reached only through its service binding (no public route); its methods are the generated
 * OpsService of proto/ops/v1 and, with capability `op_catalog`, OpCatalogService of proto/ops/catalog/v1: runOp() and
 * getOpRun(), whose runs MailsortState keeps (op-runs.ts). Each forwards to MailsortState, which reads the input strictly
 * and writes every answer with the wire codec (ops-status.ts, op-runs.ts); runOp's and getOpRun's input is read strictly
 * here too, before the object is reached. A method rejects only with `new Error(code)`: code in invalid_input /
 * unavailable, and not_found for a run getOpRun does not know.
 */
import { WorkerEntrypoint } from 'cloudflare:workers';
import type * as catalog from '@ziyixi/proto/ops/catalog/v1/op_catalog_wire';
import type * as wire from '@ziyixi/proto/ops/v1/ops_wire';
import { MAILSORT_OBJECT, type Env } from './env.ts';
import { InvalidInput, parseRunId, parseRunOpInput } from './op-runs.ts';
import type { MailsortState, OpRunOutcome } from './state.ts';

/** The answer, or the rejection Home reads (its code crosses RPC as the message). */
function settle(result: OpRunOutcome): catalog.OpRun {
  if ('error' in result) throw new Error(result.error);
  return result.ok;
}

/** Runs a strict read: an input the contract refuses rejects with invalid_input, anything else with unavailable. */
function strict(parse: () => unknown): void {
  try {
    parse();
  } catch (error) {
    throw new Error(error instanceof InvalidInput ? 'invalid_input' : 'unavailable');
  }
}

export class Ops extends WorkerEntrypoint<Env> implements wire.OpsService, catalog.OpCatalogService {
  private sorter(): DurableObjectStub<MailsortState> {
    return this.env.MAILSORT.get(this.env.MAILSORT.idFromName(MAILSORT_OBJECT));
  }

  async status(): Promise<wire.OpsStatus> {
    try {
      return await this.sorter().opsStatus();
    } catch {
      throw new Error('unavailable');
    }
  }

  async setGuard(input: wire.SetGuardInput): Promise<wire.GuardState> {
    let result: { ok: wire.GuardState } | { error: 'invalid_input' };
    try {
      result = await this.sorter().opsSetGuard(input);
    } catch {
      throw new Error('unavailable');
    }
    if ('error' in result) throw new Error(result.error);
    return result.ok;
  }

  async runOp(input: catalog.RunOpInput): Promise<catalog.OpRun> {
    strict(() => parseRunOpInput(input));
    let result: OpRunOutcome;
    try {
      result = await this.sorter().opsRunOp(input);
    } catch {
      throw new Error('unavailable');
    }
    return settle(result);
  }

  async getOpRun(runId: string): Promise<catalog.OpRun> {
    strict(() => parseRunId(runId));
    let result: OpRunOutcome;
    try {
      result = await this.sorter().opsGetOpRun(runId);
    } catch {
      throw new Error('unavailable');
    }
    return settle(result);
  }
}
