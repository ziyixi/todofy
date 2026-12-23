/** A block's fingerprint (../src/page-types.ts), read from the page. */
import type { Fingerprint, Label } from '../src/page-types.ts';
import { kindOf } from './blocks.ts';
import { childrenOf, idOf, parentOf } from './element.ts';
import { memo } from './memo.ts';
import { blind, isGenerated, NEXT_MAX, opening, textOf } from './text.ts';

const LABELS_MAX = 8;
const LABEL_MAX = 40;
/** How many levels out a label is looked for, and how many siblings a level may have (more is a list, not a label). */
const LEVELS = 4;
const SIBLINGS_MAX = 14;
const CLASSES_MAX = 12;
const TEXT_MAX = 300;
const HEADINGS = 'h1,h2,h3,h4,h5,h6';

/** The texts that name a table cell: its column's head and its row's first cell. */
function cellNames(e: Element): string[] {
  const cell = e.closest('td,th');
  const row = cell?.parentElement;
  if (!cell || !row) return [];
  const rows = [...(cell.closest('table')?.rows ?? [])];
  const head = rows.find((other) => other !== row && other.querySelector('th') !== null);
  const column = head?.children[[...row.children].indexOf(cell)];
  const first = row.children[0];
  return [column, first === cell ? undefined : first].filter((name) => name !== undefined).map(textOf);
}

/** What the sibling `near` of a block's ancestor `of`, `level` levels out, says about the block. */
function siblingName(near: Element, of: Element, level: number): string {
  const text = textOf(near);
  if (level === 1 || text.length <= 24) return text;
  const heading = near.matches(HEADINGS) ? near : near.querySelector(HEADINGS);
  const above = (near.compareDocumentPosition(of) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
  return heading !== null && level <= 3 && above ? textOf(heading) : '';
}

/** The short texts beside a block, the nearest first. */
function labelsOf(e: Element): Label[] {
  const out: Label[] = [];
  const add = (raw: string, d: number) => {
    const t = blind(raw);
    if (t === '' || t === '0' || t.length > LABEL_MAX || out.some((label) => label.raw === raw)) return;
    out.push({ t, raw, d });
  };
  for (const name of cellNames(e)) add(name, 1);
  let of = e;
  for (let level = 1; level <= LEVELS; level++) {
    const around = parentOf(of);
    if (around === null || around === document.body) break;
    const siblings = [...childrenOf(around)].filter((other) => other !== of);
    if (around.tagName !== 'TBODY' && around.tagName !== 'TABLE' && siblings.length <= SIBLINGS_MAX)
      for (const near of siblings) {
        const name = siblingName(near, of, level);
        if (name !== '' && out.length < LABELS_MAX) add(name, level);
      }
    of = around;
  }
  return out;
}

/** What a block with parts calls itself: its first heading, else its first part's text; a plain text, how it opens. */
function nameOf(e: Element): string {
  const heading = e.querySelector(HEADINGS);
  let part = heading !== null && textOf(heading) !== '' ? heading : e;
  for (;;) {
    const inner = [...childrenOf(part)].find((child) => textOf(child) !== '');
    // A part that is all of the block, or a word in the middle of its text, names nothing.
    if (inner === undefined || !textOf(part).startsWith(textOf(inner))) break;
    part = inner;
  }
  const text = textOf(part);
  return part === e || text.length > LABEL_MAX ? opening(text) : text;
}

/** The text of the next element of the same tag beside it. */
function nextOf(e: Element): string {
  let next = e.nextElementSibling;
  while (next !== null && next.tagName !== e.tagName) next = next.nextElementSibling;
  return next === null ? '' : textOf(next).slice(0, NEXT_MAX);
}

function headings(): readonly Element[] {
  const known = memo()?.headings;
  if (known) return known;
  const all = [...document.querySelectorAll(`${HEADINGS},caption`)];
  const kept = memo();
  if (kept !== null) kept.headings = all;
  return all;
}

/** The last heading before a block. They are in document order, so it is searched by halves. */
function headingAbove(e: Element): string {
  const all = headings();
  let [low, high] = [0, all.length];
  while (low < high) {
    const middle = (low + high) >> 1;
    const heading = all[middle];
    const before = heading && (heading.compareDocumentPosition(e) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
    if (before) low = middle + 1;
    else high = middle;
  }
  // A heading that holds the block is not above it.
  const heading = all.slice(0, low).findLast((other) => !other.contains(e));
  return heading === undefined ? '' : blind(textOf(heading)).slice(0, LABEL_MAX);
}

function read(e: Element): Fingerprint {
  const text = textOf(e);
  const id = idOf(e);
  const box = e.getBoundingClientRect();
  const round = (value: number) => Math.round(value * 1e4) / 1e4;
  return {
    v: 1,
    kind: kindOf(e) ?? 'text',
    tag: e.tagName,
    id: isGenerated(id) ? '' : id.slice(0, LABEL_MAX),
    cls: [...e.classList].filter((name) => name.length <= LABEL_MAX && !isGenerated(name)).slice(0, CLASSES_MAX),
    text: text.slice(0, TEXT_MAX),
    shape: blind(text).slice(0, LABEL_MAX),
    labels: labelsOf(e),
    head: headingAbove(e),
    name: nameOf(e),
    next: nextOf(e),
    fs: parseFloat(getComputedStyle(e).fontSize),
    w: round(box.width / innerWidth),
    h: round(box.height),
    x: round((box.left + box.width / 2) / innerWidth),
    y: round((box.top + scrollY) / document.documentElement.scrollHeight),
  };
}

export function fingerprint(e: Element): Fingerprint {
  const known = memo()?.prints.get(e);
  if (known !== undefined) return known;
  const print = read(e);
  memo()?.prints.set(e, print);
  return print;
}
