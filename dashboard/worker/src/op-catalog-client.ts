/**
 * Home's client of ops.catalog.v1 (proto/ops/catalog/v1/op_catalog.proto, docs/design.md §12): `runOp` and `getOpRun`
 * on an app's existing Ops binding, with ops-client.ts's binding lookup, timeout, wire codec and error mapping, for the
 * operations the registry declares (app.toml `[[operations]]`, REGISTRY.operations). It decides nothing: whether a run
 * may start (the item, the rule, the caps, the approval) is the guardrails'. Only the operation queue calls it, from
 * HomeState's Alarm (op-queue.ts), so a tick's outbound calls are unchanged.
 *
 * Before any call it refuses what the app would never run: an operation the registry does not declare for the app,
 * or declares for ops-v1's setGuard (`not_offered`, Home's 未上线); an app whose last status lacks the capability
 * `op_catalog` (`no_capability`); an input the declaration contradicts (a target, an until or a caller it does not
 * take) or the contract refuses (`invalid_input`). An answer is read with the contract's rules and must be the run
 * asked for. Results are values, never exceptions, and carry codes, timestamps and counts only.
 */
import { OpCatalogService, OpRunSchema } from '@ziyixi/proto/ops/catalog/v1/op_catalog_pb';
import type * as catalog from '@ziyixi/proto/ops/catalog/v1/op_catalog_wire';
import type * as ops from '@ziyixi/proto/ops/v1/ops_wire';
import type { OpsApp } from './api-types.ts';
import {
  callOps,
  conform,
  encode,
  missing,
  opsBinding,
  type Bindings,
  type Conformer,
  type OpsCall,
} from './ops-client.ts';
import { REGISTRY } from './registry.ts';
import type { OperationDef, RegistryDef } from './registry-types.ts';

/** The capability an app's status names when its Ops entrypoint answers ops.catalog.v1. */
export const OP_CATALOG_CAPABILITY = 'op_catalog';
const HOUR_MS = 3_600_000;

/**
 * Beyond the calls' own codes (AppErrorCode): getOpRun's `not_found` (the app has no such run: it never started it or
 * forgot it; ops.catalog.v1's own rejection, not an ops-v1 ErrorCode), and Home's refusals before a call.
 */
export type OpCatalogRefusal = 'not_found' | 'not_offered' | 'no_capability';
export type OpCatalogCall<T> = OpsCall<T, OpCatalogRefusal>;
/** What the client reads of the app's last successful status. */
export type CapabilityStatus = Pick<ops.OpsStatus, 'capabilities'>;

const GET_OP_RUN_CODES: readonly OpCatalogRefusal[] = ['not_found'];

/** The operation `op` of `app` that Home runs over ops.catalog.v1, or undefined (not offered). */
export function catalogOperation(app: OpsApp, op: string, registry: RegistryDef = REGISTRY): OperationDef | undefined {
  const operation = registry.operations.find((entry) => entry.entry === app && entry.id === op);
  return operation?.method === 'run_op' ? operation : undefined;
}

/** Whether the app's last status says its Ops entrypoint answers ops.catalog.v1. */
export function hasOpCatalog(status: CapabilityStatus | null): boolean {
  return status?.capabilities.includes(OP_CATALOG_CAPABILITY) === true;
}

/** Whether `input` asks for what the declaration takes: a target exactly when it has a kind, an until within its bound
 * exactly when it expires, a caller it does not refuse. */
export function fitsDeclaration(operation: OperationDef, input: catalog.RunOpInput, now: number): boolean {
  if ((input.target !== null) !== (operation.target !== null)) return false;
  if ((input.until !== null) !== (operation.until_max_hours !== null)) return false;
  if (input.until !== null && operation.until_max_hours !== null) {
    const until = Date.parse(input.until);
    if (!Number.isFinite(until) || until <= now || until > now + operation.until_max_hours * HOUR_MS) return false;
  }
  return operation.via === null || operation.via.includes(input.via);
}

/** A newer OpRun.state this consumer keeps: a Code (the file's own content rule), never free text. */
const STATE_CODE = /^[a-z][a-z0-9_]{0,47}$/;

/**
 * An OpRun as this consumer keeps it (ops-client.ts `conform`: the contract's bounds, unknown fields dropped, a newer
 * state kept when it is a Code), when it is the run asked for (`runId`, and `op` when known). callOps bounds the raw
 * answer. The Code check lives here, not in the IDL: ops.catalog.v1 is published, and its open list may not change.
 */
export function asOpRun(runId: string, op: string | null): Conformer<catalog.OpRun> {
  return (value) => {
    const run = conform(OpRunSchema, value);
    if (run === null || !STATE_CODE.test(run.state)) return null;
    return run.run_id === runId && (op === null || run.op === op) ? run : null;
  };
}

/** The app's Ops entrypoint as ops.catalog.v1, once its status named the capability. */
function catalogBinding(env: Bindings, app: OpsApp): Partial<catalog.OpCatalogService> | undefined {
  return opsBinding(env, app) as Partial<catalog.OpCatalogService> | undefined;
}

/**
 * What a run is judged by: `now` judges an until; `registry` declares the operation (HomeState's own, its private
 * registration included).
 */
export interface RunContext {
  readonly now: number;
  readonly registry?: RegistryDef;
}

/**
 * `runOp(input)` on `app`: the recorded run of `input.run_id` (queued, running, succeeded, failed or refused with the
 * app's code). `status` is the app's last successful status.
 */
export async function runOp(
  env: Bindings,
  app: OpsApp,
  input: catalog.RunOpInput,
  status: CapabilityStatus | null,
  { now, registry = REGISTRY }: RunContext,
): Promise<OpCatalogCall<catalog.OpRun>> {
  const operation = catalogOperation(app, input.op, registry);
  if (operation === undefined) return { ok: false, code: 'not_offered' };
  if (!hasOpCatalog(status)) return { ok: false, code: 'no_capability' };
  const args = encode(OpCatalogService.method.runOp, [input]);
  if (args === null || !fitsDeclaration(operation, input, now)) return { ok: false, code: 'invalid_input' };
  const sent = args[0] as catalog.RunOpInput;
  return callOps(() => catalogBinding(env, app)?.runOp?.(sent) ?? missing(), asOpRun(sent.run_id, sent.op));
}

/** `getOpRun(runId)` on `app`: the run's current state, or `not_found` when the app has none. */
export async function getOpRun(
  env: Bindings,
  app: OpsApp,
  runId: string,
  status: CapabilityStatus | null,
  registry: RegistryDef = REGISTRY,
): Promise<OpCatalogCall<catalog.OpRun>> {
  if (!registry.operations.some((operation) => operation.entry === app && operation.method === 'run_op'))
    return { ok: false, code: 'not_offered' };
  if (!hasOpCatalog(status)) return { ok: false, code: 'no_capability' };
  const args = encode(OpCatalogService.method.getOpRun, [runId]);
  if (args === null) return { ok: false, code: 'invalid_input' };
  const sent = args[0] as string;
  return callOps(
    () => catalogBinding(env, app)?.getOpRun?.(sent) ?? missing(),
    asOpRun(sent, null),
    undefined,
    GET_OP_RUN_CODES,
  );
}
