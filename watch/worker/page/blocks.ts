/** The blocks of a page an owner may pick: every element that shows a text or a picture of its own, and its kind. */
import type { BlockKind, Rect } from '../src/page-types.ts';
import { findDate, MONTH } from '../src/extract/date.ts';
import { childrenOf } from './element.ts';
import { memo } from './memo.ts';
import { textOf } from './text.ts';

/** An element that can be picked, with the index of the one around it. */
export interface BlockElement {
  readonly e: Element;
  readonly rect: Rect;
  readonly kind: BlockKind;
  readonly parent: number | null;
}

const SKIPPED = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'HEAD', 'BR']);
const PICTURES = new Set(['CANVAS', 'IMG', 'VIDEO', 'svg', 'PICTURE']);
/** Smaller elements are punctuation and icons, in pixels: a side, and the area. */
const MIN_SIDE = 8;
const MIN_AREA = 120;
/** Two elements whose sides differ by less than this together are one block. */
const SAME_RECT = 6;

/** The months and weekdays of English, whole words: "Decor 12" is no day. The Worker reads them too (extract/date.ts). */
const WEEKDAY = '\\b(?:mon|tues?|wed(?:nes)?|thu(?:rs)?|fri|sat(?:ur)?|sun)(?:day)?\\b';
const DATE_PARTS = new RegExp(
  `${MONTH}|${WEEKDAY}|(?<=\\d)(?:st|nd|rd|th)\\b|周[一二三四五六日]|[\\d\\s年月日号,，:：./-]`,
  'gi',
);
const DATE_MAX = 32;

/** What a text says besides a day and a time. */
export function besidesDate(text: string): string {
  return text.replace(DATE_PARTS, '');
}

function isDate(text: string): boolean {
  return text.length <= DATE_MAX && besidesDate(text).length <= 5 && findDate([text], Date.now()) !== null;
}

/** One number with a unit or a currency at most: not a phrase that holds one. */
function isNumber(text: string): boolean {
  if (text.length > 20 || (text.match(/\d+(?:[.,]\d+)*/g) ?? []).length !== 1) return false;
  return (text.match(/[^\d\s,.:：/¥$€%-]/g) ?? []).length <= 7;
}

/** What an element shows, or null when it shows nothing. */
export function kindOf(e: Element): BlockKind | null {
  if (PICTURES.has(e.tagName)) return 'picture';
  const text = textOf(e);
  if (text === '') return e.querySelector('canvas,img,svg,video') === null ? null : 'picture';
  if (isDate(text)) return 'date';
  if (isNumber(text) && e.querySelector('canvas,img') === null) return 'number';
  return 'text';
}

export function rectOf(e: Element): Rect {
  const box = e.getBoundingClientRect();
  return [box.left + scrollX, box.top + scrollY, box.width, box.height];
}

/** Whether an element shows, by its size (`rect`) and its own style. */
export function isVisible(e: Element, [, , width, height]: Rect): boolean {
  if (width * height < MIN_AREA || width < MIN_SIDE || height < MIN_SIDE) return false;
  const style = getComputedStyle(e);
  return style.visibility !== 'hidden' && style.display !== 'none' && Number(style.opacity) > 0.05;
}

function sameRect(a: Rect, b: Rect): boolean {
  return a.reduce((sum, value, i) => sum + Math.abs(value - (b[i] ?? 0)), 0) < SAME_RECT;
}

/** Every block of the page, in document order: of elements in the same place only the outermost. */
export function blocks(): BlockElement[] {
  const known = memo()?.blocks;
  if (known) return known;
  const out: BlockElement[] = [];
  const add = (e: Element, parent: number | null): number | null => {
    const rect = rectOf(e);
    if (!isVisible(e, rect)) return parent;
    const around = parent === null ? undefined : out[parent];
    if (around !== undefined && sameRect(around.rect, rect)) return parent;
    const kind = kindOf(e);
    return kind === null ? parent : out.push({ e, rect, kind, parent }) - 1;
  };
  const walk = (parentElement: Element, parent: number | null): void => {
    for (const e of childrenOf(parentElement)) {
      if (SKIPPED.has(e.tagName)) continue;
      const me = add(e, parent);
      if (e.tagName !== 'svg') walk(e, me);
    }
  };
  walk(document.body, null);
  const kept = memo();
  if (kept !== null) kept.blocks = out;
  return out;
}
