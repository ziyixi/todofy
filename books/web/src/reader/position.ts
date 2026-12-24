/**
 * Where the reader is, in a way that survives another type size, another screen and another device: the block, the letter
 * in it, and how many letters of the book come before.
 */
import { clamp, share, type Text } from '../text.ts';
import { firstRect, pageOf, type Geometry } from './geometry.ts';

export interface Spot {
  readonly chapter: number;
  /** The block's id; empty for the start of the chapter. */
  readonly block: string;
  readonly offset: number;
  /** The page in the file; 0 when nobody knows. */
  readonly page: number;
  readonly letter: number;
}

/** A chapter on its sheet. */
export interface Leaf {
  readonly chapter: number;
  readonly sheet: HTMLElement;
  readonly text: HTMLElement;
  readonly marks: HTMLElement;
  pages: number;
}

const lengthOf = (node: Node): number => node.textContent?.length ?? 0;

export const blocksOf = (text: HTMLElement): HTMLElement[] =>
  [...text.children].filter(
    (each): each is HTMLElement => each instanceof HTMLElement && !each.classList.contains('end'),
  );

export const blockIn = (text: HTMLElement, id: string): HTMLElement | null =>
  id === '' ? null : text.querySelector<HTMLElement>(`#${CSS.escape(id)}`);

/** The text node that holds a block's letter, and the letter's place in it. */
export function letterAt(block: Element, offset: number): readonly [node: Node, offset: number] {
  const walk = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
  let left = offset;
  let last: Node | null = null;
  while (walk.nextNode()) {
    last = walk.currentNode;
    if (left < lengthOf(last)) return [last, left];
    left -= lengthOf(last);
  }
  return last === null ? [block, 0] : [last, lengthOf(last)];
}

/** How many letters of a block come before a point in it. */
export function lettersBefore(block: Element, node: Node, offset: number): number {
  const range = document.createRange();
  range.setStart(block, 0);
  range.setEnd(node, offset);
  return range.toString().length;
}

/** The letter of the book at a point of a block, which may be an item of a list: a list is one block of the sheet. */
export function letterOf(book: Text, leaf: Pick<Leaf, 'chapter' | 'text'>, block: Element, offset: number): number {
  const chapter = book.chapters[leaf.chapter];
  const blocks = blocksOf(leaf.text);
  const outer = blocks.findIndex((each) => each.contains(block));
  const within = blocks[outer] === undefined ? 0 : lettersBefore(blocks[outer], block, 0);
  const gone = blocks.slice(0, outer).reduce((sum, each) => sum + lengthOf(each), within + offset);
  const all = blocks.reduce((sum, each) => sum + lengthOf(each), 0);
  return (chapter?.s ?? 0) + Math.round(share(gone, all) * (chapter?.n ?? 0));
}

function letterRect(block: Element, offset: number): DOMRect {
  const [node, at] = letterAt(block, offset);
  if (node.nodeType !== Node.TEXT_NODE || lengthOf(node) === 0) return firstRect(block);
  const range = document.createRange();
  const from = Math.min(at, lengthOf(node) - 1);
  range.setStart(node, from);
  range.setEnd(node, from + 1);
  return range.getClientRects()[0] ?? range.getBoundingClientRect();
}

/** The least number of `[0, count)` for which `holds`, when it holds from some number on; the last one otherwise. */
function least(count: number, holds: (at: number) => boolean): number {
  let from = 0;
  let to = count - 1;
  while (from < to) {
    const middle = (from + to) >> 1;
    if (holds(middle)) to = middle;
    else from = middle + 1;
  }
  return Math.max(from, 0);
}

/** The letter of a block that opens a page, when the block began on an earlier one. */
function runsOver(block: HTMLElement, text: HTMLElement, page: number, geo: Geometry): number | null {
  const rects = block.getClientRects();
  const last = rects[rects.length - 1];
  const letters = lengthOf(block);
  if (rects.length < 2 || last === undefined || letters === 0 || pageOf(last, text, geo) < page) return null;
  const there = (at: number): boolean => {
    const rect = letterRect(block, at);
    return (rect.width > 0 || rect.height > 0) && pageOf(rect, text, geo) >= page;
  };
  const at = least(letters, there);
  return there(at) ? at : null;
}

/** The page of the file that a letter stood on: a paragraph that crosses pages carries a mark where the next begins. */
function filePage(blocks: readonly HTMLElement[], at: number, inner: Element, offset: number): number {
  const numbered = (element: Element | null | undefined): number => Number(element?.getAttribute('data-p') ?? 0);
  let page = numbered(inner) || numbered(inner.closest('[data-p]'));
  for (const mark of inner.querySelectorAll('a.pg')) {
    if (lettersBefore(inner, mark, 0) <= offset) page = numbered(mark);
  }
  for (let k = at; page === 0 && k >= 0; k--)
    page = numbered(blocks[k]) || numbered(blocks[k]?.querySelector('[data-p]'));
  return page;
}

/** What stands so many letters into a block of the sheet. */
function spotAt(book: Text, leaf: Leaf, blocks: readonly HTMLElement[], at: number, offset: number): Spot | null {
  const block = blocks[at];
  if (block === undefined) return null;
  const letter = letterOf(book, leaf, block, offset);
  // A list is one block of the sheet and each of its items one of the book.
  let inner: Element = block;
  let from = offset;
  if (/^[UO]L$/.test(block.tagName)) {
    const [node] = letterAt(block, offset);
    inner = (node instanceof Element ? node : node.parentElement)?.closest('[id]') ?? block;
    if (inner !== block) from = Math.max(0, offset - lettersBefore(block, inner, 0));
  }
  const id = inner.id || (inner.querySelector('[id]')?.id ?? '');
  return { chapter: leaf.chapter, block: id, offset: from, page: filePage(blocks, at, inner, from), letter };
}

/** What stands at a letter of the book; null in a chapter without text. */
export function spotNear(book: Text, leaf: Leaf, letter: number): Spot | null {
  const chapter = book.chapters[leaf.chapter];
  const blocks = blocksOf(leaf.text);
  const all = blocks.reduce((sum, each) => sum + lengthOf(each), 0);
  let left = Math.max(0, Math.min(Math.floor(share(letter - (chapter?.s ?? 0), chapter?.n ?? 0) * all), all - 1));
  const at = blocks.findIndex((each) => {
    if (left < lengthOf(each)) return true;
    left -= lengthOf(each);
    return false;
  });
  return spotAt(book, leaf, blocks, at, left);
}

/** The first thing on a page of a sheet. */
export function spotOn(book: Text, leaf: Leaf, page: number, geo: Geometry): Spot {
  const { text } = leaf;
  const chapter = book.chapters[leaf.chapter];
  const start = { chapter: leaf.chapter, block: '', offset: 0, page: chapter?.p ?? 0, letter: chapter?.s ?? 0 };
  const blocks = blocksOf(text);
  let at = least(blocks.length, (k) => {
    const block = blocks[k];
    return block !== undefined && pageOf(firstRect(block), text, geo) >= page;
  });
  let offset = 0;
  const before = blocks[at - 1];
  const over = before === undefined ? null : runsOver(before, text, page, geo);
  if (over !== null) {
    at -= 1;
    offset = over;
  }
  return spotAt(book, leaf, blocks, at, offset) ?? start;
}

/** A letter of a block as a spot. */
export function spotIn(book: Text, leaf: Leaf, block: Element, offset: number): Spot {
  const blocks = blocksOf(leaf.text);
  const at = blocks.findIndex((each) => each.contains(block));
  const page = filePage(blocks, at, block, offset);
  return { chapter: leaf.chapter, block: block.id, offset, page, letter: letterOf(book, leaf, block, offset) };
}

/** Where a page of the file begins in a chapter: its first block, or the place in a longer one that crosses into it. */
export function pageStart(book: Text, leaf: Leaf, page: number): Spot | null {
  const places = [...leaf.text.querySelectorAll('[data-p]')].filter((each) => each.closest('.notes') === null);
  const number = (each: Element): number => Number(each.getAttribute('data-p'));
  const place = places.find((each) => number(each) === page) ?? places.find((each) => number(each) > page);
  const block = place?.closest('[id]');
  if (place === undefined || block === null || block === undefined) return null;
  return spotIn(book, leaf, block, place === block ? 0 : lettersBefore(block, place, 0));
}

/** The page of the sheet that shows a spot; null when its block is not in the chapter. */
export function pageFor(leaf: Leaf, spot: Pick<Spot, 'block' | 'offset'>, geo: Geometry): number | null {
  const block = blockIn(leaf.text, spot.block);
  if (block === null) return null;
  const rect = spot.offset > 0 ? letterRect(block, spot.offset) : firstRect(block);
  return clamp(pageOf(rect, leaf.text, geo), 0, leaf.pages - 1);
}
