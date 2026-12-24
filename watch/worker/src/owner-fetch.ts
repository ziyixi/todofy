/**
 * A page fetched because the owner asks for it now (PreviewWatch, CapturePage; ../../docs/design.md §5, §9). The
 * etiquette is a check's:
 * - the same URL is never fetched again within URL_MIN_SPACING_MS, by a preview or a check (`url_fetches`): `refresh`
 *   within that time answers the stored fetch (`cached`, with `next_fetch_time`), or RATE_LIMITED until then when
 *   nothing of it is stored (a check fetched it);
 * - the host's spacing (and the browser's): the owner waits for it (at most HOST_SPACING_MS, once), and a host that asked
 *   to back off is never fetched; one request at a time per host (host-locks.ts), so two of them never overlap.
 */
import { create } from '@ziyixi/proto/protobuf';
import { timestampFromMs } from '@ziyixi/proto/protobuf/wkt';
import { PreviewFetchSchema, type PreviewFetch } from '@ziyixi/proto/watch/ui/v1/watch_ui_service_pb';
import type { ReadConfig } from './config.ts';
import { utcDay } from './etiquette.ts';
import { mediaType } from './extract/charset.ts';
import { HOST_SPACING_MS, URL_MIN_SPACING_MS } from './limits.ts';
import { REQUESTS_PER_CHECK, type AnswerMeta, type Budget, type Obtained, type ObtainDeps } from './obtain.ts';

export interface OwnerFetchDeps extends ObtainDeps {
  /** Waits (the host's spacing). */
  readonly sleep: (ms: number) => Promise<void>;
}

/** An answer and when it was fetched. */
export interface CacheEntry {
  readonly at: number;
  readonly obtained: Obtained;
}

export interface FetchCache {
  /** A fresh entry for `config`. */
  get(config: ReadConfig, now: number): Promise<CacheEntry | undefined>;
  put(config: ReadConfig, entry: CacheEntry): Promise<void>;
}

/** What was obtained, when, and when the URL may be fetched again. */
export interface OwnerFetched extends CacheEntry {
  readonly cached: boolean;
  readonly nextFetch: number;
}

/** A RATE_LIMITED answer that sent nothing new: the host backs off, or the URL was fetched within 15 minutes. */
function waitAnswer(config: ReadConfig, now: number, until: number, meta: Partial<AnswerMeta> = {}): Obtained {
  return {
    status: 0,
    finalUrl: config.uri,
    redirects: 0,
    robotsAllowed: true,
    fetched: false,
    fetchedAt: null,
    ...meta,
    kind: 'failed',
    failure: 'RATE_LIMITED',
    retryAfter: Math.max(0, until - now),
  };
}

/** The page of `config`: from the stored fetch, or by `fetch` within the etiquette. */
export async function ownerFetch(
  deps: OwnerFetchDeps,
  cache: FetchCache,
  config: ReadConfig,
  refresh: boolean,
  fetch: (budget: Budget) => Promise<Obtained>,
): Promise<OwnerFetched> {
  const start = deps.now();
  const fetchedAt = deps.store.urlFetchedAt(config.uri, start);
  const nextFetch = fetchedAt === null ? start : fetchedAt + URL_MIN_SPACING_MS;
  const stored = await cache.get(config, start);
  // `refresh` fetches again only when the URL may be fetched again; until then the stored fetch answers.
  if (stored !== undefined && (!refresh || fetchedAt !== null))
    return { obtained: stored.obtained, at: stored.at, cached: true, nextFetch };
  if (fetchedAt !== null)
    return { obtained: waitAnswer(config, start, nextFetch), at: start, cached: false, nextFetch };
  for (let attempt = 0; ; attempt++) {
    const budget: Budget = { requests: REQUESTS_PER_CHECK, used: 0, bytes: 0 };
    const obtained = await fetch(budget);
    const now = deps.now();
    deps.store.addLedger(utcDay(now), budget.used);
    if (obtained.kind === 'deferred') {
      // The host's spacing (another request just started): wait for it once, unless a request already went out.
      const wait = obtained.until - now;
      if (attempt === 0 && !obtained.fetched && wait <= HOST_SPACING_MS) {
        await deps.sleep(Math.max(0, wait));
        continue;
      }
      return {
        obtained: waitAnswer(config, now, obtained.until, obtained),
        at: now,
        cached: false,
        nextFetch: Math.max(obtained.until, (obtained.fetchedAt ?? 0) + URL_MIN_SPACING_MS),
      };
    }
    const at = obtained.fetchedAt ?? now;
    if (obtained.kind !== 'failed' || obtained.fetched) await cache.put(config, { at, obtained });
    return { obtained, at, cached: false, nextFetch: obtained.fetched ? at + URL_MIN_SPACING_MS : now };
  }
}

/** The fetch as both answers show it. */
export function fetchMessage({ obtained, at, cached, nextFetch }: OwnerFetched): PreviewFetch {
  return create(PreviewFetchSchema, {
    httpStatus: obtained.status,
    finalUri: obtained.finalUrl,
    redirectCount: obtained.redirects,
    robotsAllowed: obtained.robotsAllowed,
    ...(obtained.kind === 'failed' ? { mimeType: mediaType(obtained.contentType ?? null) } : {}),
    fetchTime: timestampFromMs(at),
    cached,
    nextFetchTime: timestampFromMs(nextFetch),
  });
}
