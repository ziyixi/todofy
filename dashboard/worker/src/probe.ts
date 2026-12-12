/**
 * The probe of a `public_http` status source or of an `ops_v1` one's `probe` (docs/design-v2.md §3): one GET from
 * HomeState to a public, not Access-protected URL of the registry, at most once per tick (and per
 * PROBE_MIN_INTERVAL_SECONDS for owner refreshes). Only the status code, the media type of the Content-Type header and the latency are
 * looked at: `redirect: 'manual'` (a redirect is an answer, never followed), no credentials or cookies,
 * and the body is cancelled unread, except for a probe with `body: 'ops_v1'` (an app Home cannot bind, such as a
 * private one): its passing answer is read, at most PROBE_BODY_MAX_BYTES, as a contracts/ops-v1 OpsStatus (the caller's
 * `conform`, ops-client.ts asAnyStatus), and an answer that is not one fails the probe as `content_type` (the answer is
 * not the app's own).
 */
import type { OpsStatus } from '@ziyixi/proto/ops/v1/ops_wire';
import { PROBE_MIN_INTERVAL_SECONDS, PROBE_TIMEOUT_MS } from './api-types.ts';
import { NO_STATUS, type ProbeDoc, type StatusDoc } from './docs.ts';
import type { FetchLike } from './usage.ts';

/** A larger body of a `body: 'ops_v1'` probe fails it (ops-client.ts reads an app's answer up to as many characters). */
export const PROBE_BODY_MAX_BYTES = 32_768;

/** What one probe asks for: the registry's `public_http` fields. */
export interface ProbeTarget {
  readonly url: string;
  readonly expect: readonly number[];
  /** Lowercase media type without parameters; absent: any (or no) Content-Type passes. */
  readonly content_type?: string;
  /** `ops_v1`: a passing answer's body is an OpsStatus, kept in the probe's document (registry-types.ts PublicProbe). */
  readonly body?: 'ops_v1';
}

/** The reasons a failed probe gives (ProbeDoc.error), which only a passing probe resolves. */
export const PROBE_ERRORS: readonly string[] = [
  'timeout',
  'network_error',
  'http_status',
  'content_type',
] satisfies NonNullable<ProbeDoc['error']>[];

export interface ProbeResult {
  readonly ok: boolean;
  readonly http_status: number | null;
  readonly latency_ms: number | null;
  readonly error: ProbeDoc['error'];
  readonly reason?: string;
  /** The answer's OpsStatus (a probe with `body: 'ops_v1'` that passed). */
  readonly status?: OpsStatus;
}

const PROBE_REASON_RE = /^[a-z][a-z0-9_]{0,63}$/;

/**
 * One probe; never throws. `clock` is Date.now (it advances across I/O in workerd). `conform` reads a `body: 'ops_v1'`
 * answer as an OpsStatus (null: not one).
 */
export async function probeUrl(
  target: ProbeTarget,
  fetcher: FetchLike = (url, init) => globalThis.fetch(url, init),
  clock: () => number = Date.now,
  conform: (value: unknown) => OpsStatus | null = () => null,
): Promise<ProbeResult> {
  const started = clock();
  let response: Response;
  try {
    response = await fetcher(target.url, {
      method: 'GET',
      redirect: 'manual',
      headers: { accept: target.content_type ?? 'application/json' },
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
  } catch (error) {
    const timedOut = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
    return { ok: false, http_status: null, latency_ms: null, error: timedOut ? 'timeout' : 'network_error' };
  }
  const latency = Math.max(0, Math.round(clock() - started));
  const { reason, ...head } = headError(target, response);
  let { error } = head;
  let status: OpsStatus | null = null;
  if (error === null && target.body === 'ops_v1') {
    status = await readStatus(response, conform);
    if (status === null) error = 'content_type';
  } else {
    try {
      await response.body?.cancel();
    } catch {
      // Nothing to read either way.
    }
  }
  return {
    ok: error === null,
    http_status: response.status,
    latency_ms: latency,
    error,
    ...(reason === undefined ? {} : { reason }),
    ...(status === null ? {} : { status }),
  };
}

/** What is wrong with `response` before its body is read: its status (with the answer's reason) or its type. */
function headError(target: ProbeTarget, response: Response): Pick<ProbeResult, 'error' | 'reason'> {
  if (!target.expect.includes(response.status)) {
    const header = response.headers.get('x-probe-reason');
    return header !== null && PROBE_REASON_RE.test(header)
      ? { error: 'http_status', reason: header }
      : { error: 'http_status' };
  }
  if (target.content_type !== undefined && mediaType(response.headers.get('content-type')) !== target.content_type)
    return { error: 'content_type' };
  return { error: null };
}

/** The body as an OpsStatus, read up to PROBE_BODY_MAX_BYTES (a larger, unreadable or other one is null). */
async function readStatus(
  response: Response,
  conform: (value: unknown) => OpsStatus | null,
): Promise<OpsStatus | null> {
  if (response.body === null) return null;
  const reader = (response.body as ReadableStream<Uint8Array>).getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > PROBE_BODY_MAX_BYTES) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return conform(JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes)));
  } catch {
    return null;
  }
}

/** `Text/Plain; charset=utf-8` → `text/plain`; no header → null. */
export function mediaType(header: string | null): string | null {
  if (header === null) return null;
  return (header.split(';')[0] ?? '').trim().toLowerCase();
}

/** The stored document after `result` at `now`. */
export function nextProbeDoc(previous: ProbeDoc | null, result: ProbeResult, now: number): ProbeDoc {
  return {
    checked_at: now,
    ok: result.ok,
    http_status: result.http_status,
    latency_ms: result.latency_ms,
    error: result.error,
    ...(result.reason === undefined ? {} : { reason: result.reason }),
    ...(result.status === undefined ? {} : { status: result.status }),
    consecutive_failures: result.ok ? 0 : (previous?.consecutive_failures ?? 0) + 1,
  };
}

/** Whether a probe may run at `now`: never ran, or the last one is PROBE_MIN_INTERVAL_SECONDS old (or from a later clock). */
export function probeDue(previous: ProbeDoc | null, now: number): boolean {
  return (
    previous === null || now - previous.checked_at >= PROBE_MIN_INTERVAL_SECONDS * 1000 || now < previous.checked_at
  );
}

/**
 * A `body: 'ops_v1'` probe's document as an app's status (docs.ts StatusDoc, what an ops_v1 entry keeps): the status of
 * its last passing probe, from that probe's time. A failed probe keeps none: its failure is the entry's reason instead.
 */
export function probeStatusDoc(doc: ProbeDoc | null): StatusDoc {
  if (doc === null) return NO_STATUS;
  return {
    checked_at: doc.checked_at,
    ok: doc.ok,
    error: null,
    consecutive_failures: doc.consecutive_failures,
    status: doc.status ?? null,
    status_at: doc.status === undefined ? null : doc.checked_at,
  };
}
