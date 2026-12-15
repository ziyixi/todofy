/**
 * ops.catalog.v1 on the wire (proto/ops/catalog/v1/op_catalog.proto, contracts/ops-v1): the strict reading of a runOp
 * input and a getOpRun run id, the codes an Ops method rejects with, and the OpRun answer. Every answer is written by
 * the wire codec (`toWire`): codes, timestamps, counters and the run's own identifiers only.
 */
import { create } from '@ziyixi/proto/protobuf';
import {
  file_ops_catalog_v1_op_catalog,
  OpCatalogService,
  OpRunSchema,
  RunOpInputSchema,
  type RunOpInput,
} from '@ziyixi/proto/ops/catalog/v1/op_catalog_pb';
import type * as catalog from '@ziyixi/proto/ops/catalog/v1/op_catalog_wire';
import type * as ops from '@ziyixi/proto/ops/v1/ops_wire';
import { ErrorCode, ErrorCodeSchema } from '@ziyixi/proto/ops/v1/ops_pb';
import { formatMatches, fromWireArguments, toWire, wireEnum, WireJsonError } from '@ziyixi/proto/wire-json';

export type { RunOpInput };
/** A run as ops.catalog.v1 answers it, in wire JSON. */
export type OpRun = catalog.OpRun;
/** Who asks for a run (RunOpInput.via). */
export type Via = catalog.RunOpInput['via'];

/** The codes an ops-v1 method rejects with (contracts/ops-v1): the message crosses RPC intact. */
export const OPS_ERROR_CODES: readonly string[] = wireEnum(ErrorCodeSchema, ErrorCode).names;
/** ops.catalog.v1 rejects with ops-v1's codes, and getOpRun with `not_found` for a run the app has none of. */
export const OP_CATALOG_ERROR_CODES: readonly string[] = [...OPS_ERROR_CODES, 'not_found'];

/** Thrown for an input the contract refuses; its message is the ops-v1 code `invalid_input`. */
export class InvalidInput extends Error {
  constructor() {
    super('invalid_input');
  }
}

/** Thrown when the ledger holds as many runs of the new one's kind as it may; its message is `unavailable`. */
export class LedgerFull extends Error {
  constructor() {
    super('unavailable');
  }
}

/** Rejects with an ops-v1 code: the message crosses RPC intact. */
export function opsError(code: ops.ErrorCode): never {
  throw new Error(code);
}

/** Rejects only with one of `codes` (ops-v1's by default); a bug or a storage error is `unavailable`. */
export async function opsCall<T>(operation: () => Promise<T>, codes: readonly string[] = OPS_ERROR_CODES): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    // eslint-disable-next-line preserve-caught-error -- only the code crosses the binding; the cause may hold SQL or URLs
    throw new Error(error instanceof Error && codes.includes(error.message) ? error.message : 'unavailable');
  }
}

/** Whether `value` is an ops.catalog.v1 `Code`: a job's own error code may be reported as it is. */
export function isCatalogCode(value: unknown): value is string {
  return typeof value === 'string' && formatMatches(file_ops_catalog_v1_op_catalog, 'Code', value);
}

function strict<T>(parse: () => T): T {
  try {
    return parse();
  } catch (error) {
    if (error instanceof WireJsonError) throw new InvalidInput();
    throw error;
  }
}
/** runOp's input read strictly with the contract's rules; anything else throws InvalidInput. */
export function parseRunOpInput(input: unknown): RunOpInput {
  return strict(() => fromWireArguments(OpCatalogService.method.runOp, [input]));
}
/** getOpRun's run id, read the same way. */
export function parseRunId(runId: unknown): string {
  return strict(() => fromWireArguments(OpCatalogService.method.getOpRun, [runId])).runId;
}

/** The UTC day of `time` (YYYY-MM-DD), the unit of an operation's daily cap. */
export const utcDay = (time: number): string => new Date(time).toISOString().slice(0, 10);
const iso = (time: number): string => new Date(time).toISOString();
/** A run's input identity: its wire JSON as the codec writes it. A repeated run_id with another one is refused. */
export const inputKey = (request: RunOpInput): string => JSON.stringify(toWire(RunOpInputSchema, request));

/** What an OpRun answer says; times are epoch milliseconds. */
export interface RunAnswer {
  readonly runId: string;
  readonly op: string;
  readonly state: string;
  readonly code?: string | null;
  readonly startedAt: number;
  readonly finishedAt?: number | null;
  readonly effectUntil?: number | null;
  readonly counters?: Readonly<Record<string, number>>;
}
/** The OpRun answer in wire JSON. */
export function opRunAnswer(fields: RunAnswer): OpRun {
  return toWire(
    OpRunSchema,
    create(OpRunSchema, {
      runId: fields.runId,
      op: fields.op,
      state: fields.state,
      ...(fields.code ? { code: fields.code } : {}),
      startedAt: iso(fields.startedAt),
      ...(fields.finishedAt == null ? {} : { finishedAt: iso(fields.finishedAt) }),
      ...(fields.effectUntil == null ? {} : { effectUntil: iso(fields.effectUntil) }),
      counters: { ...fields.counters },
    }),
  );
}
