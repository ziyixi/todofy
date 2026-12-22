/**
 * PreviewWatch (../../docs/design.md §5, §9): every stage of the pipeline for given settings, without storing anything
 * but the fetch's etiquette rows (the host's spacing, the day's request count, a robots.txt verdict). The phone's block
 * picker builds include and exclude selectors from its blocks.
 *
 * A page fetched for a preview in the last PREVIEW_CACHE_MS is previewed again from its stored fetch (the owner tries
 * selectors one after another), at most PREVIEW_CACHE_ENTRIES pages. A preview always asks for HTML (acceptFor), so
 * the block picker has elements even on a site that serves markdown to agents. The etiquette is owner-fetch.ts's.
 */
import { create } from '@ziyixi/proto/protobuf';
import { DiffLine_Kind } from '@ziyixi/proto/watch/ui/v1/change_pb';
import {
  PreviewBlockSchema,
  PreviewItemSchema,
  PreviewTriggerSchema,
  PreviewWatchResponseSchema,
  type PreviewWatchResponse,
} from '@ziyixi/proto/watch/ui/v1/watch_ui_service_pb';
import { acceptFor, type ReadConfig } from './config.ts';
import { buildContent, viewOf, type Content } from './content.ts';
import { evaluateReads, isJudged } from './evaluate-reads.ts';
import { extract } from './extract/index.ts';
import { findNumber } from './extract/number.ts';
import { cleanLine } from './normalize.ts';
import {
  PREVIEW_BLOCKS_MAX,
  PREVIEW_CACHE_ENTRIES,
  PREVIEW_CACHE_MS,
  PREVIEW_ITEMS_MAX,
  PREVIEW_LINES_MAX,
  PREVIEW_TEXT_MAX,
} from './limits.ts';
import { failureReason, suppressionReason, triggerKind } from './model.ts';
import { obtain, type Obtained } from './obtain.ts';
import { fetchMessage, ownerFetch, type CacheEntry, type FetchCache, type OwnerFetchDeps } from './owner-fetch.ts';
import { alignKeys, alike, decodeSnapshot, gunzip, gzip } from './snapshot.ts';
import { evaluate, type Evaluation } from './triggers.ts';
import type { Store } from './store.ts';

/** The largest gzipped body a cache row holds (a Durable Object SQLite row is at most 2 MB). */
const CACHE_BODY_MAX = 1_900_000;

/**
 * The cache of previewed fetches, in WatchState's SQLite (`previews`): an object leaves memory after seconds without
 * requests, and the owner taps blocks more slowly than that. At most PREVIEW_CACHE_ENTRIES rows of PREVIEW_CACHE_MS;
 * the body is stored gzipped (a page whose compressed body is over CACHE_BODY_MAX is not cached).
 */
export class PreviewCache implements FetchCache {
  private readonly store: Store;

  constructor(store: Store) {
    this.store = store;
  }

  /**
   * The fetch a config makes: one per URL and the options that change the request (the source's kind does not: the
   * same URL is fetched once in URL_MIN_SPACING_MS, whatever the owner tries on it).
   */
  static key(config: ReadConfig): string {
    return JSON.stringify([config.uri, config.fetcher, config.locale, config.allowHttp, config.ignoreRobots]);
  }

  /** A fresh entry for `config`. */
  async get(config: ReadConfig, now: number): Promise<CacheEntry | undefined> {
    const row = this.store.one<{ at: number; meta: string; body: ArrayBuffer | null }>(
      'SELECT at, meta, body FROM previews WHERE key = ? AND at > ?',
      PreviewCache.key(config),
      now - PREVIEW_CACHE_MS,
    );
    if (row === undefined) return undefined;
    const meta = JSON.parse(row.meta) as Obtained;
    const obtained: Obtained =
      meta.kind === 'answer'
        ? { ...meta, body: row.body === null ? new Uint8Array(0) : await gunzip(new Uint8Array(row.body)) }
        : meta;
    return { at: row.at, obtained };
  }

  async put(config: ReadConfig, entry: CacheEntry): Promise<void> {
    const { obtained } = entry;
    const body = obtained.kind === 'answer' ? await gzip(obtained.body) : null;
    if (body !== null && body.byteLength > CACHE_BODY_MAX) return;
    const meta = obtained.kind === 'answer' ? { ...obtained, body: undefined, evidence: undefined } : obtained;
    this.store.run(
      'INSERT OR REPLACE INTO previews (key, at, meta, body) VALUES (?, ?, ?, ?)',
      PreviewCache.key(config),
      entry.at,
      JSON.stringify(meta),
      body === null ? null : body.slice().buffer,
    );
    this.store.run(
      'DELETE FROM previews WHERE key NOT IN (SELECT key FROM previews ORDER BY at DESC, rowid DESC LIMIT ?)',
      PREVIEW_CACHE_ENTRIES,
    );
  }
}

const clip = (text: string) => (text.length > PREVIEW_TEXT_MAX ? `${text.slice(0, PREVIEW_TEXT_MAX - 1)}…` : text);

/** An existing watch's stored texts that stages 4 and 5 compare with: its notified state and its previous check's. */
export interface Comparison {
  readonly baselineId: number;
  readonly seenId: number | null;
}

/** What the watch would say of the page as it reads now; a judged page's change still needs its second read. */
function evaluatePreview(config: ReadConfig, baseline: Content, previous: Content, now: Content): Evaluation {
  if (isJudged(config)) return evaluateReads(config, [baseline], [now]);
  const [told, view] = alignKeys(baseline, now);
  return evaluate(config.trigger, told, previous, view);
}

/** The preview of `config`, compared with an existing watch's texts when `comparison` is given. */
export async function preview(
  deps: OwnerFetchDeps,
  cache: PreviewCache,
  config: ReadConfig,
  refresh: boolean,
  comparison: Comparison | null,
): Promise<PreviewWatchResponse> {
  const fetched = await ownerFetch(deps, cache, config, refresh, (budget) =>
    obtain(deps, config, budget, null, acceptFor(config.source, true)),
  );
  const { obtained, at } = fetched;
  const fetch = fetchMessage(fetched);
  const response = create(PreviewWatchResponseSchema, { fetch });
  if (obtained.kind !== 'answer') {
    // Only a failure has a reason; a 304 or a busy host shows the fetch alone.
    if (obtained.kind === 'failed') response.failure = failureReason(obtained.failure);
    return response;
  }
  fetch.bodyBytes = obtained.body.byteLength;
  const extraction = await extract({
    source: config.source,
    contentType: obtained.contentType,
    body: obtained.body,
    url: obtained.finalUrl,
    blocks: true,
  });
  fetch.mimeType = extraction.info.mediaType;
  fetch.charset = extraction.info.charset.label;
  fetch.metaCharset = extraction.info.charset.source === 'meta' || extraction.info.charset.source === 'xml';
  fetch.markdown = extraction.info.markdown;
  response.blocks = extraction.info.blocks
    .slice(0, PREVIEW_BLOCKS_MAX)
    .map((block) => create(PreviewBlockSchema, { ...block, text: clip(block.text) }));
  if (!extraction.ok) {
    response.failure = failureReason(extraction.failure);
    return response;
  }
  const page = extraction.page;
  response.extractedLines = page.lines.slice(0, PREVIEW_LINES_MAX).map(clip);
  response.items = (page.items ?? [])
    .slice(0, PREVIEW_ITEMS_MAX)
    .map((item) => create(PreviewItemSchema, { key: clip(item.key), text: clip(item.text) }));
  response.availability = page.availability ?? '';
  const label = config.trigger.kind === 'number' ? config.trigger.label : '';
  response.numberValue = findNumber(page.lines.map(cleanLine), label)?.text ?? '';
  const built = buildContent(page, config.normalize, config.trigger, at);
  response.linesTruncated = page.truncated || page.lines.length > PREVIEW_LINES_MAX;
  if (!built.ok) {
    response.failure = failureReason(built.failure);
    return response;
  }
  // As compared: without the owner's ignored lines (content.ts viewOf), on both sides.
  const ignored = config.normalize.ignoredLines;
  const view = viewOf(built.content, ignored);
  response.normalizedLines = view.content.lines.slice(0, PREVIEW_LINES_MAX).map(clip);
  response.linesTruncated ||= view.content.lines.length > PREVIEW_LINES_MAX;
  response.maskedTokenCount = built.masked;
  response.ignoredLineCount = view.ignored;
  if (comparison !== null) {
    const snapshot = deps.store.snapshot(comparison.baselineId);
    const seen = comparison.seenId === null ? undefined : deps.store.snapshot(comparison.seenId);
    if (snapshot !== undefined) {
      const [told, text] = alike(await decodeSnapshot(snapshot.body), built.content);
      const baseline = viewOf(told, ignored).content;
      const previous = seen === undefined ? baseline : viewOf(await decodeSnapshot(seen.body), ignored).content;
      const evaluation = evaluatePreview(config, baseline, previous, viewOf(text, ignored).content);
      response.trigger = create(PreviewTriggerSchema, {
        fired: evaluation.fired,
        triggerKind: triggerKind(evaluation.kind),
        suppressionReason:
          evaluation.added + evaluation.removed === 0 && evaluation.previous === evaluation.current
            ? suppressionReason(null)
            : suppressionReason(evaluation.reason),
        addedLineCount: evaluation.added,
        removedLineCount: evaluation.removed,
        diffLines: evaluation.diff.ops.slice(0, 200).map((op) => ({
          kind: op.kind === 'added' ? DiffLine_Kind.ADDED : DiffLine_Kind.REMOVED,
          text: clip(op.text),
        })),
        previousValue: evaluation.previous,
        currentValue: evaluation.current,
      });
    }
  }
  return response;
}
