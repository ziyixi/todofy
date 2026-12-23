/**
 * How a watched block is read (../../docs/design.md §5): the owner's choice names one block of a page, and each check
 * reads it the cheapest way that is known to show it.
 *
 * - The browser finds the block by its selector and fingerprint (../page), and remembers where it is now (`blocks`).
 *   When the page's own HTML holds the same text at that selector, plain requests read it from then on, at the owner's
 *   interval; otherwise the browser does, at its longer one. A picture is always the browser's.
 * - A plain request cannot tell a redesign from a change, so the browser looks again before a change is confirmed,
 *   within a day of any other difference, and every week. These looks are extra: they take at most half of the day's
 *   browser time, and one that fails is followed by a plain read.
 * - A plain request that no longer reads the block hands it back to the browser a minute later, which is no failure of
 *   the page. A challenge page or a rate limit is never answered that way.
 */
import { printText, readPrint } from './block-source.ts';
import type { BlockRead, ReadConfig, SourceConfig, WatchConfig } from './config.ts';
import { buildContent, sameContent, type Content } from './content.ts';
import { utcDay } from './etiquette.ts';
import { supportedSelector } from './extract/html.ts';
import { extract } from './extract/index.ts';
import type { FailureCode } from './health.ts';
import {
  BLOCK_CHANGED_LOOKUP_MS,
  BLOCK_LOOKUP_MS,
  BLOCK_SELECTOR_MAX,
  BROWSER_DAILY_MS,
  INTERVAL,
  REREAD_SPACING_MS,
} from './limits.ts';
import type { FoundInPage } from './obtain.ts';
import type { BlockRow, Store, WatchRow } from './store.ts';

type BlockWatch = Pick<WatchRow, 'id' | 'read_hash'>;

/** The block the browser marked, without what it holds but does not show. */
const MARKED: SourceConfig = {
  kind: 'html',
  include: ['[data-watch-block]'],
  exclude: ['[data-watch-hidden]'],
  keepLinks: false,
  keepLandmarks: true,
};
const selected = (selector: string): SourceConfig => ({ ...MARKED, include: [selector], exclude: [] });

/** Where a watched block was last found, or where it was picked. */
export function blockPlace(store: Store, row: BlockWatch, config: WatchConfig): Omit<BlockRead, 'pictures'> | null {
  const { source } = config;
  if (source.kind !== 'block') return null;
  const last = store.block(row);
  const print = last === undefined ? null : readPrint(last.print);
  return last === undefined || print === null
    ? { selector: source.selector, print: source.print }
    : { selector: last.selector, print };
}

/** Whether the browser reads a block that a plain request could. */
function looksAgain(
  store: Store,
  row: Pick<WatchRow, 'pending_change' | 'failures'>,
  last: BlockRow,
  now: number,
): boolean {
  if (row.failures > 0 || (row.pending_change === null && now < last.look_at)) return false;
  const { browser_ms: used, browser_exhausted: exhausted } = store.ledger(utcDay(now));
  return exhausted === 0 && used < BROWSER_DAILY_MS / 2;
}

/** The settings of the check of `row` at `now`: the owner's, but for a block's source, fetcher and interval. */
export function readPlan(
  store: Store,
  row: BlockWatch & Pick<WatchRow, 'pending_change' | 'failures'>,
  config: WatchConfig,
  now: number,
): ReadConfig {
  const { source } = config;
  const place = blockPlace(store, row, config);
  if (source.kind !== 'block' || place === null) return { ...config, source: source as SourceConfig };
  const last = store.block(row);
  const block = { ...place, pictures: source.picture ? [] : null };
  const plain = last?.via === 'http';
  if (plain && !looksAgain(store, row, last, now)) return { ...config, source: selected(block.selector), block };
  const intervalMinutes = plain ? config.intervalMinutes : Math.max(config.intervalMinutes, INTERVAL.browser.min);
  return { ...config, source: MARKED, fetcher: 'browser', intervalMinutes, block };
}

/** Whether a plain request reads `content` at `selector` too, by the page's own bytes. */
async function readsPlainly(
  config: ReadConfig,
  selector: string,
  { raw, rawType }: FoundInPage,
  content: Content,
  now: number,
): Promise<boolean> {
  if (raw === null || !supportedSelector(selector)) return false;
  const source = selected(selector);
  const read = await extract({ source, contentType: rawType, body: raw, url: config.uri, blocks: false });
  if (!read.ok) return false;
  const built = buildContent(read.page, config.normalize, config.trigger, now);
  return built.ok && sameContent(built.content, content, config.trigger);
}

/**
 * Remembers where the browser found the block and how it is read next. True: the plain requests before had read
 * something else (the block moved, or they do not see it as it is), so what differed was not the block.
 */
export async function keepFound(
  store: Store,
  row: BlockWatch,
  config: ReadConfig,
  answer: FoundInPage,
  { content, now }: { readonly content: Content; readonly now: number },
): Promise<boolean> {
  const { block, how } = answer.found;
  if (block === null) return false;
  const last = store.block(row);
  const known = last?.selector ?? config.block?.selector ?? '';
  const selector = block.selector.length > BLOCK_SELECTOR_MAX ? known : block.selector;
  const print = printText(block.print);
  const place = { watch_id: row.id, read_hash: row.read_hash, selector, print };
  if (last?.via === 'browser' && last.selector === selector && now < last.look_at) {
    if (last.print !== print) store.putBlock({ ...last, ...place });
    return false;
  }
  const plain = config.block?.pictures === null && (await readsPlainly(config, selector, answer, content, now));
  store.putBlock({ ...place, via: plain ? 'http' : 'browser', look_at: now + BLOCK_LOOKUP_MS });
  // A plain request that lost its selector may already have handed the block to the browser.
  return selector !== known || (last?.via === 'http' && (how !== 'selector' || !plain));
}

/** A plain request read another text: the browser looks within a day whether it is still the block's. */
export function lookSoon(store: Store, row: BlockWatch, now: number): void {
  const last = store.block(row);
  const at = now + BLOCK_CHANGED_LOOKUP_MS;
  if (last !== undefined && last.look_at > at) store.putBlock({ ...last, look_at: at });
}

const NOT_READ: ReadonlySet<FailureCode> = new Set([
  'SELECTOR_MISS',
  'TOO_SHORT',
  'WRONG_CONTENT_TYPE',
  'MOJIBAKE',
  'VALUE_MISSING',
]);

/** Whether a plain request's failure means that the block must be read as it was picked, in the browser. */
function needsBrowser(config: ReadConfig, failure: FailureCode, status: number): boolean {
  if (config.block === undefined || config.fetcher === 'browser') return false;
  // Not a page that is gone, nor a limit (RATE_LIMITED).
  if (failure === 'HTTP_ERROR') return status >= 400 && status < 500 && status !== 404 && status !== 410;
  return NOT_READ.has(failure);
}

/** A check of a block that failed, as record.ts has it. */
interface FailedCheck {
  readonly deps: { readonly store: Store };
  readonly row: WatchRow;
  readonly config: ReadConfig;
  readonly at: { readonly now: number; readonly fetchedAt: number | null };
  readonly status: number;
}

/**
 * What a failed check says about how the block is read. True: the browser reads it a minute later instead, and the
 * failure does not count.
 */
export function rereadsInBrowser({ deps, row, config, at, status }: FailedCheck, failure: FailureCode): boolean {
  const last = config.block === undefined ? undefined : deps.store.block(row);
  if (last === undefined) return false;
  if (needsBrowser(config, failure, status)) {
    deps.store.putBlock({ ...last, via: 'browser', look_at: at.now + BLOCK_LOOKUP_MS });
    deps.store.updateWatch(row.id, {
      next_check_at: (at.fetchedAt ?? at.now) + REREAD_SPACING_MS,
      reread: 1,
      check_requested: 0,
    });
    return true;
  }
  if (config.fetcher === 'browser' && last.via === 'http') {
    // Lost: plain requests would read another block's text. Any other failure of an extra look: again in a day.
    const next = failure === 'BLOCK_LOST' ? { via: 'browser' as const } : { look_at: at.now + BLOCK_CHANGED_LOOKUP_MS };
    deps.store.putBlock({ ...last, ...next });
  }
  return false;
}
