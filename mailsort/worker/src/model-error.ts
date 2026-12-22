/**
 * What a failed model request said, beside the selected provider's safe error code (`<provider>_error`): the Router's
 * reason, its google.rpc.Code and the HTTP status when it refused by one, and when the failures began. The status names
 * them as the metrics of the provider's signal (ops-status.ts), so a reader tells a Router or provider outage that
 * passes from a request or an answer that needs a change. Codes and numbers only: never a message.
 */
import type { ClassificationProviderName } from './settings.ts';
import type { Store } from './store.ts';

/** How the request failed (ClassificationError.refusal). */
export interface Refusal {
  /** The Router's reason, e.g. `MODEL_UNAVAILABLE`; empty when it gave none. */
  readonly reason: string;
  /** google.rpc.Code: 14 (UNAVAILABLE) for a transport failure. */
  readonly rpcCode: number;
  /** The HTTP status when the Router answered with one instead of a result. */
  readonly httpStatus?: number;
}

interface Stored extends Partial<Refusal> {
  /** The safe code this belongs to: another code in `<provider>_error` makes it out of date. */
  readonly code: string;
  /** Milliseconds: the first of the failures in a row. */
  readonly since: number;
}

type Meta = Pick<Store, 'getMeta' | 'setMeta' | 'deleteMeta'>;
const HOUR_MS = 3_600_000;
const errorKey = (provider: ClassificationProviderName): string => `${provider}_error`;
const detailKey = (provider: ClassificationProviderName): string => `${provider}_error_detail`;

function stored(store: Meta, provider: ClassificationProviderName): Stored | null {
  const text = store.getMeta(detailKey(provider));
  return text === null ? null : (JSON.parse(text) as Stored);
}

/** Records the provider's newest failure; the failures in a row keep when the first one was. */
export function recordModelError(
  store: Meta,
  provider: ClassificationProviderName,
  code: string,
  refusal: Refusal | undefined,
  at: number,
): void {
  const failing = store.getMeta(errorKey(provider)) !== null;
  const detail: Stored = { code, since: (failing ? stored(store, provider)?.since : undefined) ?? at, ...refusal };
  store.setMeta(errorKey(provider), code);
  store.setMeta(detailKey(provider), JSON.stringify(detail));
}

/** A request succeeded: the provider's failures are over. */
export function clearModelError(store: Meta, provider: ClassificationProviderName): void {
  store.deleteMeta(errorKey(provider), detailKey(provider));
}

/**
 * The metrics of the provider's signal and when its failures began: `rpc_code`, `http_status` when there was one,
 * `age_hours` since the first failure in a row, and 1 for the Router's reason under its lower-case name. Nothing for an
 * error recorded by an earlier release, or one the settings report without a failed request.
 */
export function modelErrorFacts(
  store: Meta,
  provider: ClassificationProviderName,
  code: string,
  now: number,
): { readonly metrics: Record<string, number>; readonly since?: number } {
  const detail = stored(store, provider);
  if (detail?.code !== code) return { metrics: {} };
  const reason = (detail.reason ?? '').toLowerCase();
  return {
    since: detail.since,
    metrics: {
      age_hours: Math.max(0, Math.floor((now - detail.since) / HOUR_MS)),
      ...(detail.rpcCode === undefined ? {} : { rpc_code: detail.rpcCode }),
      ...(detail.httpStatus === undefined ? {} : { http_status: detail.httpStatus }),
      ...(/^[a-z][a-z0-9_]{0,47}$/.test(reason) ? { [reason]: 1 } : {}),
    },
  };
}
