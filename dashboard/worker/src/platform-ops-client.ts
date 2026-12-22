/**
 * Home's signed client of the deployment daemon's operations method (`platform.ops.v1`,
 * proto/platform/ops/v1/ops_command_service.proto; platform/go/ops/README.md "Operations
 * channel"): RunOperation and GetOperation under /api/ops/v1/ on the VPS runtime host (PLATFORM_OPS_ORIGIN), for the
 * operations the registry declares with method `platform_op` (app.toml `[[operations]]`). It decides nothing: whether a
 * run may start is the guardrails'. Only the operation queue calls it, from HomeState's Alarm (op-queue.ts), one request
 * per call it counts, so a tick's outbound calls are unchanged.
 *
 * A request carries what the daemon checks, in its order: Home's service token for the path's own Access application
 * (PLATFORM_OPS_ACCESS_CLIENT_ID, PLATFORM_OPS_ACCESS_CLIENT_SECRET), the operations bearer (PLATFORM_OPS_TOKEN), and,
 * for RunOperation, the Ed25519 signature of HomeState's key (platform-ops-key.ts) over the request's other fields in
 * canonical JSON: keys sorted, no whitespace, `expires_at` in whole seconds (the daemon's codec would rewrite
 * Date.toISOString()'s ".000" and refuse the body). The request expires REQUEST_TTL_MS after it is signed, within the
 * daemon's ten minutes. Its nonce is the run's id without the `op-` prefix (a UUID4), and the operation's id at the
 * daemon is its nonce: a run sent again after a lost answer is the same operation there, and GetOperation reads it.
 *
 * Before any request it refuses what the daemon would never run: an operation the registry does not declare with
 * `platform_op` (`not_offered`), a deployment without the channel's origin, bearer or service token (`not_configured`),
 * a request the IDL refuses or the codec would rewrite (`invalid_input`). An answer is read with the IDL's rules and must
 * be the operation asked for (`invalid_output` otherwise); a refusal is a closed code of its google.rpc.Status reason,
 * and nothing else of a body is kept. A request is bounded by PLATFORM_OPS_TIMEOUT_MS and its answer by
 * ANSWER_MAX_BYTES; a redirect is never followed, and one, like an Access refusal without a status body, is
 * `access_denied`. Results are values, never exceptions, and nothing is logged.
 */
import { OperationSchema, RunOperationRequestSchema } from '@ziyixi/proto/platform/ops/v1/ops_command_service_pb';
import type * as platform from '@ziyixi/proto/platform/ops/v1/ops_command_service_wire';
import { parseStatus } from '@ziyixi/proto/rpc-status';
import { conformWire, fromWire, toWire, WireJsonError } from '@ziyixi/proto/wire-json';
import { inject } from '@ziyixi/tracing';
import { boundedText } from './github-actions.ts';
import type { OperationDef, RegistryDef } from './registry-types.ts';

/** A request is refused by the daemon this long after it was signed (its bound: ten minutes ahead of its clock). */
export const REQUEST_TTL_MS = 5 * 60_000;
export const PLATFORM_OPS_TIMEOUT_MS = 10_000;
/** An answer larger than this is `invalid_output`: an Operation is a few hundred bytes. */
export const ANSWER_MAX_BYTES = 8192;
export const RUN_PATH = '/api/ops/v1/operations:run';
export const OPERATION_PATH = '/api/ops/v1/operations/';

/** What the Worker's configuration holds of the channel (env.ts): the origin, the bearer and Home's service token. */
export interface PlatformOpsConfig {
  readonly PLATFORM_OPS_ORIGIN?: string;
  readonly PLATFORM_OPS_TOKEN?: string;
  readonly PLATFORM_OPS_ACCESS_CLIENT_ID?: string;
  readonly PLATFORM_OPS_ACCESS_CLIENT_SECRET?: string;
}

/** HomeState's key (platform-ops-key.ts PlatformOpsKey), made at `now` on first use: its id, and its signature of bytes. */
export interface PlatformSigner {
  current(now: number): Promise<{ readonly key_id: string }>;
  sign(bytes: Uint8Array, now: number): Promise<{ readonly key_id: string; readonly signature: string }>;
}

/**
 * Why a call has no Operation: Home's refusals before a request; `timeout`, `unavailable` (no answer, a 5xx, a refusal
 * this build does not know) and `invalid_output`, which say nothing about the operation; the edge's `access_denied`; and
 * the daemon's: its operations bearer (`unauthorized`, also when the channel is off there), the signature or its key
 * (`signature_invalid`), the expiry (`request_expired`), a nonce another request holds (`nonce_reused`), an operation it
 * does not hold (`not_found`).
 */
export type PlatformOpsCode =
  | 'not_offered'
  | 'not_configured'
  | 'invalid_input'
  | 'timeout'
  | 'unavailable'
  | 'invalid_output'
  | 'access_denied'
  | 'unauthorized'
  | 'signature_invalid'
  | 'request_expired'
  | 'nonce_reused'
  | 'not_found';
export type PlatformCall<T> =
  { readonly ok: true; readonly value: T } | { readonly ok: false; readonly code: PlatformOpsCode };

/** The daemon's ErrorInfo reasons (platform.ops.v1 ErrorReason, common.errors.v1 CommonReason) and Home's code of each. */
const REASONS: Readonly<Record<string, PlatformOpsCode>> = {
  UNAUTHORIZED: 'unauthorized',
  SIGNATURE_INVALID: 'signature_invalid',
  REQUEST_EXPIRED: 'request_expired',
  NONCE_REUSED: 'nonce_reused',
  OPERATION_NOT_FOUND: 'not_found',
  BAD_REQUEST: 'invalid_input',
};

export type PlatformFetch = (url: string, init: RequestInit) => Promise<Response>;

/** The operation `op` of `app` that the registry runs through the daemon, or undefined (not offered). */
export function platformOperation(registry: RegistryDef, app: string, op: string): OperationDef | undefined {
  const operation = registry.operations.find((entry) => entry.entry === app && entry.id === op);
  return operation?.method === 'platform_op' ? operation : undefined;
}

const RUN_ID = /^op-([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/;

/** A run's nonce: its id (guardrails/tokens.ts newId) without `op-`; null for any other id. */
export function nonceOf(runId: string): string | null {
  return RUN_ID.exec(runId)?.[1] ?? null;
}

/** An instant as the daemon's codec writes it: RFC 3339 UTC in whole seconds, without a fraction. */
export function wholeSeconds(at: number): string {
  return new Date(Math.floor(at / 1000) * 1000).toISOString().replace('.000Z', 'Z');
}

/** `value` with every object's keys sorted, for the canonical JSON. */
function sorted(value: unknown): unknown {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, sorted((value as Record<string, unknown>)[key])]),
  );
}

/** The bytes the daemon verifies: the request without its signature, keys sorted, no whitespace (RFC 8785 for these values). */
export function canonicalBytes(fields: Omit<platform.RunOperationRequest, 'signature'>): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(sorted(fields)));
}

/** The channel's settings, or null when one is missing or malformed: not configured. */
export function platformOpsSettings(
  config: PlatformOpsConfig,
): { readonly origin: string; readonly headers: Readonly<Record<string, string>> } | null {
  const token = (config.PLATFORM_OPS_TOKEN ?? '').trim();
  const id = (config.PLATFORM_OPS_ACCESS_CLIENT_ID ?? '').trim();
  const secret = (config.PLATFORM_OPS_ACCESS_CLIENT_SECRET ?? '').trim();
  let origin: URL;
  try {
    origin = new URL(config.PLATFORM_OPS_ORIGIN ?? '');
  } catch {
    return null;
  }
  // The daemon's own rule for its operations bearer: 24 to 512 characters without whitespace.
  const plain = (value: string, min: number) => value.length >= min && value.length <= 512 && !/\s/.test(value);
  if (
    origin.protocol !== 'https:' ||
    origin.origin !== config.PLATFORM_OPS_ORIGIN ||
    !plain(token, 24) ||
    !plain(id, 1) ||
    !plain(secret, 1)
  )
    return null;
  return {
    origin: origin.origin,
    headers: {
      authorization: `Bearer ${token}`,
      'cf-access-client-id': id,
      'cf-access-client-secret': secret,
      accept: 'application/json',
      'user-agent': 'home',
    },
  };
}

/** The request as the codec reads it strictly and writes it back, when that changes nothing (else the daemon refuses it). */
function canonicalRequest(request: platform.RunOperationRequest): boolean {
  try {
    const written = toWire(
      RunOperationRequestSchema,
      fromWire(RunOperationRequestSchema, request, { strict: true }).message,
    );
    return JSON.stringify(sorted(written)) === JSON.stringify(sorted(request));
  } catch (error) {
    if (error instanceof WireJsonError) return false;
    throw error;
  }
}

/**
 * The signed request for `op` with `nonce` at `now`: the fields the daemon verifies, their signature by the key, and
 * nothing else; null when the IDL refuses them, or the key changed while it signed.
 */
export async function signedRequest(
  op: string,
  nonce: string,
  signer: PlatformSigner,
  now: number,
): Promise<platform.RunOperationRequest | null> {
  const { key_id: keyId } = await signer.current(now);
  // The operation id is checked with the IDL's closed list below, with every other field.
  const fields = {
    op_id: op as platform.RunOperationRequest['op_id'],
    params: {},
    nonce,
    expires_at: wholeSeconds(now + REQUEST_TTL_MS),
    key_id: keyId,
  };
  const signed = await signer.sign(canonicalBytes(fields), now);
  if (signed.key_id !== keyId) return null;
  const request: platform.RunOperationRequest = { ...fields, signature: signed.signature };
  return canonicalRequest(request) ? request : null;
}

/** An Operation as this client keeps it (the IDL's rules, a lenient read: unknown fields dropped, a newer state kept). */
function conformed(value: unknown): platform.Operation | null {
  try {
    return conformWire(OperationSchema, value);
  } catch (error) {
    if (error instanceof WireJsonError) return null;
    throw error;
  }
}

/** One request and its answer: the Operation of `nonce` (and `op`, when known), or why there is none. Never throws. */
async function exchange(
  url: string,
  init: RequestInit,
  nonce: string,
  op: string | null,
  fetcher: PlatformFetch,
): Promise<PlatformCall<platform.Operation>> {
  let response: Response;
  try {
    response = await fetcher(url, {
      ...init,
      redirect: 'manual',
      signal: AbortSignal.timeout(PLATFORM_OPS_TIMEOUT_MS),
    });
  } catch (error) {
    const timedOut = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
    return { ok: false, code: timedOut ? 'timeout' : 'unavailable' };
  }
  // A redirect is the edge's login, never the daemon's: it is not followed.
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel();
    return { ok: false, code: 'access_denied' };
  }
  let value: unknown;
  try {
    const text = await boundedText(response, ANSWER_MAX_BYTES);
    value = text === null ? null : JSON.parse(text);
  } catch {
    value = null;
  }
  if (response.status === 200) {
    const operation = conformed(value);
    return operation !== null && operation.operation_id === nonce && (op === null || operation.op_id === op)
      ? { ok: true, value: operation }
      : { ok: false, code: 'invalid_output' };
  }
  return { ok: false, code: refusalCode(response.status, value) };
}

/** Why an answer of `status` (not 200) with body `value` holds no operation: its reason's code, Access's or unavailable. */
function refusalCode(status: number, value: unknown): PlatformOpsCode {
  const reason = parseStatus(status, value)?.reason;
  const code = reason === undefined ? undefined : REASONS[reason];
  if (code !== undefined) return code;
  // Access answers its refusals with a page, not a status.
  return reason === undefined && (status === 401 || status === 403) ? 'access_denied' : 'unavailable';
}

/** Home's calls of the daemon's operations method, as the operation queue makes them (one request each at most). */
export interface PlatformOps {
  /** RunOperation for `app`'s `op`, run `runId`: the operation it started (queued, or refused) or the one it already holds. */
  run(app: string, op: string, runId: string, now: number): Promise<PlatformCall<platform.Operation>>;
  /** GetOperation of run `runId`: how it is now, or `not_found` when the daemon holds none. */
  get(app: string, op: string, runId: string): Promise<PlatformCall<platform.Operation>>;
}

export interface PlatformOpsDeps {
  readonly config: PlatformOpsConfig;
  readonly signer: PlatformSigner;
  /** HomeState's registry, its private registration included. */
  readonly registry: RegistryDef;
  readonly fetcher?: PlatformFetch;
}

/** `fetch` that passes the caller's trace on: the platform does not follow a call to the VPS by itself. */
const traced: PlatformFetch = (url, init) => {
  const headers = new Headers(init.headers);
  inject(headers);
  return globalThis.fetch(url, { ...init, headers });
};

/** The signed client over `deps`: a request only for a declared operation, a configured channel and a run's id. */
export function platformOps(deps: PlatformOpsDeps): PlatformOps {
  const fetcher = deps.fetcher ?? traced;
  const ready = (app: string, op: string, runId: string) => {
    if (platformOperation(deps.registry, app, op) === undefined) return { ok: false, code: 'not_offered' } as const;
    const settings = platformOpsSettings(deps.config);
    if (settings === null) return { ok: false, code: 'not_configured' } as const;
    const nonce = nonceOf(runId);
    return nonce === null ? ({ ok: false, code: 'invalid_input' } as const) : ({ ok: true, settings, nonce } as const);
  };
  return {
    async run(app, op, runId, now) {
      const checked = ready(app, op, runId);
      if (!checked.ok) return checked;
      const request = await signedRequest(op, checked.nonce, deps.signer, now);
      if (request === null) return { ok: false, code: 'invalid_input' };
      const init = {
        method: 'POST',
        headers: { ...checked.settings.headers, 'content-type': 'application/json' },
        body: JSON.stringify(request),
      };
      return exchange(checked.settings.origin + RUN_PATH, init, checked.nonce, op, fetcher);
    },
    async get(app, op, runId) {
      const checked = ready(app, op, runId);
      if (!checked.ok) return checked;
      return exchange(
        `${checked.settings.origin}${OPERATION_PATH}${checked.nonce}`,
        { method: 'GET', headers: checked.settings.headers },
        checked.nonce,
        op,
        fetcher,
      );
    },
  };
}
