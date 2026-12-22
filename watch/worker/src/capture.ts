/**
 * CapturePage (../../docs/design.md §5, §9): a page opened in the browser for the owner to pick a block on, as one
 * picture and the place of every block. Nothing of the page's HTML leaves this Worker. The etiquette is a preview's
 * (owner-fetch.ts); the capture is kept PREVIEW_CACHE_MS, so the owner can come back to it.
 */
import { create } from '@ziyixi/proto/protobuf';
import { BlockSource_Kind, BlockSourceSchema, type BlockSource } from '@ziyixi/proto/watch/ui/v1/watch_pb';
import {
  CapturePageResponseSchema,
  PageBlockSchema,
  type CapturePageResponse,
} from '@ziyixi/proto/watch/ui/v1/watch_ui_service_pb';
import { blockPlace } from './block-read.ts';
import { blockTitle, printText } from './block-source.ts';
import { toBase64 } from './browser-page.ts';
import type { ReadConfig, WatchConfig } from './config.ts';
import { mediaType } from './extract/charset.ts';
import { CAPTURE_BLOCKS_MAX, CAPTURE_LIKELY_MAX, PREVIEW_CACHE_ENTRIES, PREVIEW_CACHE_MS } from './limits.ts';
import { failureReason } from './model.ts';
import { obtainCapture, type Obtained } from './obtain.ts';
import { fetchMessage, ownerFetch, type CacheEntry, type FetchCache, type OwnerFetchDeps } from './owner-fetch.ts';
import type { BlockKind, PageBlock, PageBlocks } from './page-types.ts';
import { PreviewCache } from './preview.ts';
import { gunzip, gzip } from './snapshot.ts';
import type { Store, WatchRow } from './store.ts';

const HTML = new Set(['text/html', 'application/xhtml+xml', '']);
/** A row of the store holds 2 MB: a capture whose picture and blocks are larger together is not kept. */
const ROW_MAX = 1_900_000;

/** The stored part of a capture that is no bytes: the answer, and which watch's block `found` is. */
interface CaptureMeta {
  readonly obtained: Obtained;
  readonly page: Omit<PageBlocks, 'blocks'> | null;
  readonly watch: string;
}

/** The recent captures (`captures`), for one watch's block or none. */
class CaptureCache implements FetchCache {
  private readonly store: Store;
  private readonly watch: string;

  constructor(store: Store, watch: string) {
    this.store = store;
    this.watch = watch;
  }

  async get(config: ReadConfig, now: number): Promise<CacheEntry | undefined> {
    const row = this.store.one<{ at: number; meta: string; blocks: ArrayBuffer | null; jpeg: ArrayBuffer | null }>(
      'SELECT at, meta, blocks, jpeg FROM captures WHERE key = ? AND at > ?',
      PreviewCache.key(config),
      now - PREVIEW_CACHE_MS,
    );
    if (row === undefined) return this.asSent(config, now);
    const { obtained, page, watch } = JSON.parse(row.meta) as CaptureMeta;
    if (obtained.kind !== 'answer' || page === null || row.blocks === null || row.jpeg === null)
      return { at: row.at, obtained };
    const blocks = JSON.parse(new TextDecoder().decode(await gunzip(new Uint8Array(row.blocks)))) as PageBlock[];
    // Another watch's block says nothing about this one's.
    const found = watch === this.watch ? {} : { found: [], how: null };
    const capture = { blocks: { ...page, blocks, ...found }, jpeg: new Uint8Array(row.jpeg) };
    return { at: row.at, obtained: { ...obtained, body: new Uint8Array(0), capture } };
  }

  /** An address that answered no HTML, whose answer a preview may read as a feed or JSON. */
  private async asSent(config: ReadConfig, now: number): Promise<CacheEntry | undefined> {
    const entry = await new PreviewCache(this.store).get({ ...config, fetcher: 'http' }, now);
    return entry?.obtained.kind === 'answer' && !HTML.has(mediaType(entry.obtained.contentType)) ? entry : undefined;
  }

  async put(config: ReadConfig, entry: CacheEntry): Promise<void> {
    const { obtained } = entry;
    if (obtained.kind === 'answer' && obtained.capture === undefined) {
      await new PreviewCache(this.store).put({ ...config, fetcher: 'http' }, entry);
      return;
    }
    const capture = obtained.kind === 'answer' ? obtained.capture : undefined;
    const { blocks: list, ...page } = capture?.blocks ?? { blocks: [] };
    const blocks = capture === undefined ? null : await gzip(new TextEncoder().encode(JSON.stringify(list)));
    const jpeg = capture?.jpeg ?? null;
    if ((blocks?.byteLength ?? 0) + (jpeg?.byteLength ?? 0) > ROW_MAX) return;
    const kept = obtained.kind === 'answer' ? { ...obtained, body: undefined, capture: undefined } : obtained;
    this.store.run(
      'INSERT OR REPLACE INTO captures (key, at, meta, blocks, jpeg) VALUES (?, ?, ?, ?, ?)',
      PreviewCache.key(config),
      entry.at,
      JSON.stringify({ obtained: kept, page: capture === undefined ? null : page, watch: this.watch }),
      blocks === null ? null : blocks.slice().buffer,
      jpeg === null ? null : jpeg.slice().buffer,
    );
    this.store.run(
      'DELETE FROM captures WHERE key NOT IN (SELECT key FROM captures ORDER BY at DESC, rowid DESC LIMIT ?)',
      PREVIEW_CACHE_ENTRIES,
    );
  }
}

/** How far down an owner most likely looks, in CSS pixels, and how long a value with its unit is. */
const LIKELY_HEIGHT = 2400;
const LIKELY_TEXT_MAX = 40;

/**
 * The blocks an owner most likely came for: named numbers and dates near the top, the largest print first, and not a
 * block around another one of them. Indexes in document order.
 */
export function likelyBlocks(blocks: readonly PageBlock[]): number[] {
  const values = blocks.flatMap((block, index) => {
    const { kind, text, print, rect } = block;
    // A heading with a number in it (an address, a model) names a thing: the values beside it are what changes.
    const named = print.labels.length > 0 && !/^H[1-6]$/.test(print.tag);
    return (kind === 'number' || kind === 'date') && named && text.length <= LIKELY_TEXT_MAX && rect[1] < LIKELY_HEIGHT
      ? [{ block, index }]
      : [];
  });
  const around = new Set(values.map(({ block }) => block.parent));
  return values
    .filter(({ index }) => !around.has(index))
    .sort((a, b) => b.block.print.fs - a.block.print.fs || a.index - b.index)
    .slice(0, CAPTURE_LIKELY_MAX)
    .map(({ index }) => index)
    .sort((a, b) => a - b);
}

const KIND: Readonly<Record<BlockKind, BlockSource_Kind>> = {
  text: BlockSource_Kind.TEXT,
  number: BlockSource_Kind.NUMBER,
  date: BlockSource_Kind.DATE,
  picture: BlockSource_Kind.PICTURE,
};

function sourceOf({ kind, print, selector, text }: PageBlock): BlockSource {
  return create(BlockSourceSchema, { kind: KIND[kind], fingerprint: printText(print), selector, text });
}

/** The watch whose block the owner picks again. */
export interface PickedBefore {
  readonly row: WatchRow;
  readonly config: WatchConfig;
}

/** The page of `config` (its fetcher the browser), and where `watch`'s block is on it now. */
export async function capture(
  deps: OwnerFetchDeps,
  config: ReadConfig,
  refresh: boolean,
  watch: PickedBefore | null,
): Promise<CapturePageResponse> {
  const find = watch === null ? null : blockPlace(deps.store, watch.row, watch.config);
  const cache = new CaptureCache(
    deps.store,
    find === null || watch === null ? '' : `${watch.row.id}:${watch.row.read_hash}`,
  );
  const fetched = await ownerFetch(deps, cache, config, refresh, (budget) =>
    obtainCapture(deps, config, budget, { maxBlocks: CAPTURE_BLOCKS_MAX, find }),
  );
  const { obtained } = fetched;
  const response = create(CapturePageResponseSchema, { fetch: fetchMessage(fetched) });
  if (obtained.kind !== 'answer') {
    if (obtained.kind === 'failed') response.failure = failureReason(obtained.failure);
    return response;
  }
  if (response.fetch !== undefined) response.fetch.mimeType = mediaType(obtained.contentType);
  if (obtained.capture === undefined) {
    response.failure = failureReason('WRONG_CONTENT_TYPE');
    return response;
  }
  const { blocks: page, jpeg } = obtained.capture;
  response.title = page.title;
  response.jpegBase64 = toBase64(jpeg);
  response.width = page.width;
  response.height = page.height;
  response.truncated = page.truncated;
  response.blocks = page.blocks.map((block) => {
    const [left, top, width, height] = block.rect;
    const parent = block.parent === null ? {} : { parent: block.parent };
    const title = blockTitle(block.print);
    return create(PageBlockSchema, { left, top, width, height, ...parent, source: sourceOf(block), title });
  });
  response.likelyBlocks = likelyBlocks(page.blocks);
  response.foundBlocks = [...page.found];
  response.blockFound = page.how === 'selector' || page.how === 'matched';
  return response;
}
