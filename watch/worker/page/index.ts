/**
 * The program Watch runs inside a rendered page (docs/design.md §5): it lists the blocks of a page and finds a watched
 * block again. The Worker evaluates it as text in a world of its own, so the page's scripts can neither see nor change
 * it; it only reads the page, but for the two attributes that mark a found block for the extraction.
 */
import type { Fingerprint, FoundBlock, PageBlock, PageBlocks, PageProgram, Rect } from '../src/page-types.ts';
import { type BlockElement, blocks, rectOf } from './blocks.ts';
import { parentOf } from './element.ts';
import { fingerprint } from './fingerprint.ts';
import { locate } from './match.ts';
import { pass } from './memo.ts';
import { compare } from './picture.ts';
import { lastingSelector, pathOf } from './selector.ts';
import { isLoading, prepare, sleep } from './settle.ts';
import { textOf } from './text.ts';

const TEXT_MAX = 300;
const BLOCK_MARK = 'data-watch-block';
const HIDDEN_MARK = 'data-watch-hidden';
const RETRY_MS = 400;
const MIN_VISIBLE_AREA = 120;

function overlap(a: Rect, b: Rect): Rect {
  const left = Math.max(a[0], b[0]);
  const top = Math.max(a[1], b[1]);
  const width = Math.min(a[0] + a[2], b[0] + b[2]) - left;
  const height = Math.min(a[1] + a[3], b[1] + b[3]) - top;
  return [left, top, Math.max(0, width), Math.max(0, height)];
}

/** The part of a block that shows: inside `page` and inside every ancestor that cuts off what does not fit. */
function shownPart(block: BlockElement, page: Rect, clips: Map<Element, Rect | null>): Rect {
  let rect = overlap(block.rect, page);
  for (let at = parentOf(block.e); at !== null && at !== document.body; at = parentOf(at)) {
    let clip = clips.get(at);
    if (clip === undefined) {
      clip = getComputedStyle(at).overflow === 'visible' ? null : rectOf(at);
      clips.set(at, clip);
    }
    if (clip !== null) rect = overlap(rect, clip);
  }
  return rect.map(Math.round) as unknown as Rect;
}

function describe(e: Element, rect: Rect, selector: string): Omit<PageBlock, 'parent'> {
  const print = fingerprint(e);
  return { rect, kind: print.kind, text: print.text.slice(0, TEXT_MAX), selector, print };
}

function list(options: Parameters<PageProgram['list']>[0]): PageBlocks {
  const { find, maxBlocks } = options;
  const { clientWidth: width, scrollHeight } = document.documentElement;
  const height = Math.min(scrollHeight, options.maxHeight);
  return pass(() => {
    const clips = new Map<Element, Rect | null>();
    const all = blocks();
    const places = new Map<number, number>();
    const elements: Element[] = [];
    const out: PageBlock[] = [];
    let truncated = scrollHeight > height;
    for (const [i, block] of all.entries()) {
      const rect = shownPart(block, [0, 0, width, height], clips);
      if (rect[2] * rect[3] < MIN_VISIBLE_AREA) continue;
      if (out.length === maxBlocks) {
        truncated = true;
        break;
      }
      places.set(i, out.length);
      const parent = block.parent === null ? null : (places.get(block.parent) ?? null);
      elements.push(block.e);
      out.push({ ...describe(block.e, rect, pathOf(block.e)), parent });
    }
    const match = find === null ? null : locate(find.print, find.selector);
    const found = (match?.near ?? []).map((e) => elements.findIndex((other) => other === e)).filter((i) => i >= 0);
    return {
      title: document.title.replace(/\s+/g, ' ').trim().slice(0, TEXT_MAX),
      width,
      height,
      blocks: out,
      truncated,
      found,
      how: match?.how ?? null,
    };
  });
}

/** Marks a block, and what it holds but does not show, for the extraction. */
function mark(e: Element): void {
  for (const name of [BLOCK_MARK, HIDDEN_MARK])
    for (const other of document.querySelectorAll(`[${name}]`)) other.removeAttribute(name);
  e.setAttribute(BLOCK_MARK, '');
  for (const inner of e.querySelectorAll('*')) {
    const style = getComputedStyle(inner);
    if (style.display === 'none' || style.visibility === 'hidden') inner.setAttribute(HIDDEN_MARK, '');
  }
}

async function find(print: Fingerprint, selector: string, limitMs: number): Promise<FoundBlock> {
  const end = performance.now() + limitMs;
  let last = pass(() => locate(print, selector));
  let text = last.e === null ? null : textOf(last.e);
  while (performance.now() < end) {
    await sleep(RETRY_MS);
    const now = pass(() => locate(print, selector));
    const shown = now.e === null ? null : textOf(now.e);
    const settled = now.e !== null && now.e === last.e && shown === text && !isLoading(now.e);
    [last, text] = [now, shown];
    if (settled) break;
  }
  const { e, how } = last;
  if (e === null) return { how, block: null };
  mark(e);
  const rect = rectOf(e).map(Math.round) as unknown as Rect;
  return { how, block: pass(() => describe(e, rect, lastingSelector(e))) };
}

const program: PageProgram = { prepare, list, find, compare };

Object.assign(globalThis, { watchPage: program });
