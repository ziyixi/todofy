/**
 * The TodofyCore object in todofy-core, called over JS RPC (docs/gateway-contract.md §3), every call within a limit.
 *
 * Nothing generates these types from the class: keep `Coordinator` in step with the RPC methods of
 * worker/src/runtime/coordinator.ts and `CoreResult` with its `Result.wire()`.
 */
import type * as catalog from '@ziyixi/proto/ops/catalog/v1/op_catalog_wire';
import type * as ops from '@ziyixi/proto/ops/v1/ops_wire';
import { limited } from '@ziyixi/worker-kit/dependency';
import type { Env } from './env.ts';
import { errorEnvelope, errorResponse, jsonText, type Context } from './http.ts';

const INSTANCE = 'inbox-v1';
/** What the core does for one call is D1 work, and D1 ends a query itself after 30 s. */
const CORE_MS = 60_000;
/** A report may be computed for the request: the core gives the model 180 s (core/backoff.ts REPORT_ON_DEMAND_BUDGET). */
export const REPORT_MS = 210_000;

/**
 * How the core answers a request. An exception reaches the gateway only as an opaque error, so every expected
 * outcome, errors included, comes back as this value.
 */
export interface CoreResult {
  readonly status: number;
  /** The JSON text of a 200, exactly as the core serialised it; null for 204 and errors. */
  readonly body: string | null;
  /** Set exactly when status >= 400; the gateway adds the request ID to the envelope. */
  readonly error: { readonly code: string; readonly message: string } | null;
  /** Seconds until a 429 may be retried, sent as Retry-After. */
  readonly retry_after: number | null;
}

/**
 * How TodofyCore answers one todofy.ui.v1 rpc (worker/src/runtime/owner-ui.ts): the response message as wire
 * JSON text and the next page's cursor (JSON text), or an ErrorInfo reason with an optional MailEvent detail (wire
 * JSON text) and the seconds of a Retry-After.
 */
export type UiAnswer = UiOk | UiRefusal;
export interface UiOk {
  readonly ok: string;
  readonly next_cursor: string | null;
}
export interface UiRefusal {
  readonly error: string;
  readonly detail: string | null;
  readonly retry_after: number | null;
}

/**
 * How TodofyCore answers one todofy.mail.v1 rpc (worker/src/runtime/mail.ts): the response message as wire JSON
 * text, or an ErrorInfo reason with the seconds of a Retry-After.
 */
export type MailAnswer = { readonly ok: string } | { readonly error: string; readonly retry_after: number | null };

/** The core's facts for GetIntegration: whether each core secret is set, never its value. */
export interface CoreSetup {
  readonly mail_source_id: string;
  readonly configured: Readonly<Record<string, boolean>>;
}

export type ReportKind = 'summary' | 'recommendation';

/**
 * How an ops-v1 method of the core answers (contracts/ops-v1): a value, or an ops.v1 ErrorCode; getOpRun also answers
 * ops.catalog.v1's `not_found` (the core's ledger holds no such run).
 */
export type OpsAnswer<T> =
  { readonly ok: T; readonly error?: undefined } | { readonly error: ops.ErrorCode | 'not_found' };

/** Arguments come only from the gateway, so client headers never reach the object. */
export interface Coordinator extends Rpc.DurableObjectBranded {
  /** The Idempotency-Key header (null when absent) and the unread webhook body. */
  ingest(idempotencyKey: string | null, body: ReadableStream | null): Promise<CoreResult>;
  /** Run the alarm loop now (the cron). */
  wake(): Promise<void>;
  /** A report for a request whose Basic credential the gateway accepted; `query` has no "?". */
  newsletter(kind: ReportKind, query: string): Promise<CoreResult>;
  /** Count a failed Basic credential: 401, or 429 once the hour's failures are used up. */
  newsletter_auth_failure(): Promise<CoreResult>;
  /**
   * One todofy.ui.v1 rpc (ui.ts) for the canonical Access owner: the rpc's name, its decoded request as wire JSON
   * and, for a list, the cursor of its page token as JSON (null for the first page).
   */
  owner_ui(owner: string, method: string, request: string, cursor: string | null): Promise<UiAnswer>;
  setup(): Promise<CoreSetup>;
  /** One todofy.mail.v1 rpc from the Mail entrypoint (src/mail.ts): the rpc's name and its request in wire JSON. */
  mail(method: string, request: string): Promise<MailAnswer>;
  // ops-v1 (the Ops entrypoint, src/ops.ts). Structured inputs travel as JSON text; the core reads them strictly and
  // writes every answer with the wire JSON profile (worker/src/core/ops.ts).
  ops_status(): Promise<OpsAnswer<ops.OpsStatus>>;
  ops_set_guard(input: string): Promise<OpsAnswer<ops.GuardState>>;
  ops_canary_result(eventId: string): Promise<OpsAnswer<ops.CanaryResult>>;
  // ops.catalog.v1 (capability op_catalog) on the same entrypoint: the input as JSON text, the run id as it came.
  ops_run_op(input: string): Promise<OpsAnswer<catalog.OpRun>>;
  ops_get_op_run(runId: string): Promise<OpsAnswer<catalog.OpRun>>;
}

export function coordinator(env: Env, limitMs = CORE_MS): DurableObjectStub<Coordinator> {
  return limited('todofy_core', env.COORDINATOR.getByName(INSTANCE), limitMs);
}

function toResponse(requestId: string, result: CoreResult): Response {
  const headers: Record<string, string> =
    result.retry_after === null ? {} : { 'retry-after': String(result.retry_after) };
  if (result.error !== null) {
    return errorEnvelope(requestId, result.status, result.error.code, result.error.message, headers);
  }
  return result.body === null ? new Response(null, { status: result.status }) : jsonText(result.body, result.status);
}

/** One core call as an HTTP response; one that fails or does not answer in time is 503 `unavailable`. */
export async function answer(
  ctx: Context,
  call: (core: DurableObjectStub<Coordinator>) => Promise<CoreResult>,
  limitMs?: number,
): Promise<Response> {
  let result: CoreResult;
  try {
    result = await call(coordinator(ctx.env, limitMs));
  } catch {
    return errorResponse(ctx.requestId, 503, 'unavailable');
  }
  return toResponse(ctx.requestId, result);
}
