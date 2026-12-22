/**
 * What Watch reads inside a page the browser rendered (../../docs/design.md §5): one watched block, or every block with
 * the page's picture. The program of ../page runs in a world of its own (CDP's isolated world), so the page's scripts can
 * neither see nor change it; what it answers is still the page's data. browser.ts navigates, applies the request policy
 * and bounds the time of all of this.
 */
import type { Browser, HTTPResponse } from '@cloudflare/puppeteer';
import type { BlockRead } from './config.ts';
import { CAPTURE_SCREENSHOT_MAX } from './evidence-extract.ts';
import { CAPTURE_HEIGHT_MAX, CAPTURE_IMAGE_MAX, FETCH_MAX_BYTES, SECOND } from './limits.ts';
import type { FoundBlock, PageBlocks, PageProgram, PictureDifference, Rect } from './page-types.ts';

export type RenderPage = Awaited<ReturnType<Browser['newPage']>>;

/** The network is quiet, or this long passed: a page that keeps a connection open is read all the same. */
const IDLE = { idleTime: 500, concurrency: 2, timeout: 4 * SECOND };
const SETTLE_MS = 3 * SECOND;
const FIND_MS = 6 * SECOND;
/** Between the two shots that show what moves by itself. */
const MOVING_MS = SECOND;
/** What is kept of a page without its block, for the challenge check. */
const LOST_HTML_MAX = 256 * 1024;
/** The part of a tall block its picture shows, in CSS pixels. */
const CROP_HEIGHT_MAX = 2000;

interface Shot {
  readonly quality: number;
  readonly scale: number;
}
/** Tried in turn until the picture is small enough. A block's keeps its scale: it is compared pixel by pixel. */
const CROP_SHOTS: readonly Shot[] = [65, 45, 25].map((quality) => ({ quality, scale: 1 }));
const PAGE_SHOTS: readonly Shot[] = [
  { quality: 70, scale: 1 },
  { quality: 45, scale: 1 },
  { quality: 45, scale: 0.7 },
  { quality: 40, scale: 0.5 },
];

/** A block's picture, as wide and high as it is in CSS pixels. */
export interface BlockPicture {
  readonly bytes: Uint8Array;
  readonly width: number;
  readonly height: number;
}

export interface BlockReading {
  readonly found: FoundBlock;
  /** A small document of the block alone, or the start of a page without it; null: too large. */
  readonly html: string | null;
  /** The main document's bytes, to see whether a plain request reads the same (null: not needed, or gone). */
  readonly raw: Uint8Array | null;
  readonly picture: BlockPicture | null;
  /** Its picture against BlockRead.pictures (null: its text is read, or it has no picture). */
  readonly difference: PictureDifference | null;
}

export interface CaptureRequest {
  readonly maxBlocks: number;
  /** The block to say where it is now. */
  readonly find: Pick<BlockRead, 'print' | 'selector'> | null;
}

export interface PageCapture {
  readonly blocks: PageBlocks;
  readonly jpeg: Uint8Array;
}

interface World {
  evaluate(expression: string): Promise<unknown>;
  call<Name extends keyof PageProgram>(
    name: Name,
    ...args: Parameters<PageProgram[Name]>
  ): Promise<Awaited<ReturnType<PageProgram[Name]>>>;
}

/** The program, loaded in its own world of the page's main frame. */
async function openWorld(page: RenderPage, program: string): Promise<World> {
  const client = await page.createCDPSession();
  const { frameTree } = await client.send('Page.getFrameTree');
  const { executionContextId: contextId } = await client.send('Page.createIsolatedWorld', {
    frameId: frameTree.frame.id,
    worldName: 'watch',
  });
  const evaluate = async (expression: string): Promise<unknown> => {
    const answer = await client.send('Runtime.evaluate', {
      expression,
      contextId,
      awaitPromise: true,
      returnByValue: true,
    });
    if (answer.exceptionDetails !== undefined) throw new Error('page_program_failed');
    return answer.result.value as unknown;
  };
  await evaluate(program);
  return {
    evaluate,
    call: <Name extends keyof PageProgram>(name: Name, ...args: Parameters<PageProgram[Name]>) =>
      evaluate(`watchPage.${name}(${args.map((arg) => JSON.stringify(arg)).join(', ')})`) as Promise<
        Awaited<ReturnType<PageProgram[Name]>>
      >,
  };
}

/** Waits until a page that answered has stopped loading, at most a few seconds. */
export async function untilQuiet(page: RenderPage): Promise<void> {
  await page.waitForNetworkIdle(IDLE).catch(() => undefined);
}

/** The first of `shots` of `rect` that fits `maxBytes`, or null. */
async function shoot(
  page: RenderPage,
  [x, y, width, height]: Rect,
  shots: readonly Shot[],
  maxBytes: number,
): Promise<Uint8Array | null> {
  for (const { quality, scale } of shots) {
    const bytes = await page.screenshot({
      type: 'jpeg',
      quality,
      clip: { x, y, width, height, scale },
      captureBeyondViewport: true,
    });
    if (bytes.byteLength <= maxBytes) return new Uint8Array(bytes);
  }
  return null;
}

async function pictureOf(page: RenderPage, rect: Rect): Promise<BlockPicture | null> {
  const [left, top, width] = rect;
  const height = Math.min(rect[3], CROP_HEIGHT_MAX);
  if (width < 1 || height < 1) return null;
  const bytes = await shoot(page, [left, top, width, height], CROP_SHOTS, CAPTURE_SCREENSHOT_MAX).catch(() => null);
  return bytes === null ? null : { bytes, width, height };
}

export function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let at = 0; at < bytes.length; at += 8192) binary += String.fromCharCode(...bytes.subarray(at, at + 8192));
  return btoa(binary);
}

/** How a block's picture differs from `pictures`, from a second shot a moment later. */
async function differenceOf(
  page: RenderPage,
  world: World,
  rect: Rect,
  picture: BlockPicture,
  pictures: readonly string[],
): Promise<PictureDifference | null> {
  await new Promise((resolve) => setTimeout(resolve, MOVING_MS));
  const second = await pictureOf(page, rect);
  if (second === null) return null;
  return world.call('compare', [toBase64(picture.bytes), toBase64(second.bytes)], pictures);
}

/** The marked block alone, with the page's title; null when it is over `max` characters. */
function blockHtml(max: number): string {
  return `(() => {
    const block = document.querySelector('[data-watch-block]');
    const html = block === null ? '' : block.outerHTML;
    if (html === '' || html.length > ${String(max)}) return null;
    const title = document.createElement('title');
    title.textContent = document.title;
    return '<!doctype html><html><head>' + title.outerHTML + '</head><body>' + html + '</body></html>';
  })()`;
}

const PAGE_HTML = `document.documentElement.outerHTML.slice(0, ${String(LOST_HTML_MAX)})`;

/** The page's own bytes as the site sent them, or null when the browser does not have them any more. */
export async function documentBytes(response: HTTPResponse | null): Promise<Uint8Array | null> {
  const bytes = await response?.buffer().catch(() => null);
  return bytes == null || bytes.byteLength > FETCH_MAX_BYTES ? null : new Uint8Array(bytes);
}

/** Finds a watched block and reads it. */
export async function readBlock(
  page: RenderPage,
  response: HTTPResponse | null,
  program: string,
  { print, selector, pictures }: BlockRead,
): Promise<BlockReading> {
  const world = await openWorld(page, program);
  await world.call('prepare', { settleMs: SETTLE_MS, maxHeight: CAPTURE_HEIGHT_MAX });
  const found = await world.call('find', print, selector, FIND_MS);
  if (found.block === null) {
    const html = await world.evaluate(PAGE_HTML);
    return { found, html: String(html), raw: null, picture: null, difference: null };
  }
  const { rect } = found.block;
  const html = (await world.evaluate(blockHtml(FETCH_MAX_BYTES / 4))) as string | null;
  const picture = await pictureOf(page, rect);
  const asPicture = pictures !== null;
  return {
    found,
    html,
    raw: asPicture ? null : await documentBytes(response),
    picture,
    difference: asPicture && picture !== null ? await differenceOf(page, world, rect, picture, pictures) : null,
  };
}

/** Lists a page's blocks and takes its picture; null: no picture of it is small enough. */
export async function capturePage(
  page: RenderPage,
  program: string,
  { maxBlocks, find }: CaptureRequest,
): Promise<{ readonly html: string; readonly capture: PageCapture } | null> {
  const world = await openWorld(page, program);
  await world.call('prepare', { settleMs: SETTLE_MS, maxHeight: CAPTURE_HEIGHT_MAX });
  const blocks = await world.call('list', { maxHeight: CAPTURE_HEIGHT_MAX, maxBlocks, find });
  const jpeg = await shoot(page, [0, 0, blocks.width, blocks.height], PAGE_SHOTS, CAPTURE_IMAGE_MAX);
  if (jpeg === null) return null;
  return { html: String(await world.evaluate(PAGE_HTML)), capture: { blocks, jpeg } };
}
