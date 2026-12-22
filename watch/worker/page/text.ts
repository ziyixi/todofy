/** Texts of a page and how alike two of them are. Pure but for `textOf`, which reads the page. */
import { memo } from './memo.ts';

const OPENING_MAX = 14;
/** How much of the text of the next block in a list is kept. */
export const NEXT_MAX = 40;

/** The text an element shows, on one line. */
export function textOf(e: Element): string {
  const known = memo()?.texts.get(e);
  if (known !== undefined) return known;
  const shown = (e as Partial<HTMLElement>).innerText ?? e.textContent;
  const text = shown.replace(/\s+/g, ' ').trim();
  memo()?.texts.set(e, text);
  return text;
}

/** A name a build or a framework made up (`css-1x2y3z`, `item-91042`): it may be another one tomorrow. */
export function isGenerated(name: string): boolean {
  return /\d{3,}|^[a-z]{1,3}[-_]?[a-z0-9]{5,}$/i.test(name) && !/^[a-z]+$/.test(name);
}

/** A text without its numbers' values. */
export function blind(text: string): string {
  return text.replace(/\d+/g, '0').trim();
}

function shared<T>(a: ReadonlySet<T>, b: ReadonlySet<T>): number {
  let n = 0;
  for (const item of a) if (b.has(item)) n++;
  return n;
}

function pairs(text: string): Set<string> {
  const out = new Set<string>();
  const from = blind(text);
  if (from.length < 2) out.add(from);
  for (let i = 0; i < from.length - 1; i++) out.add(from.slice(i, i + 2));
  return out;
}

/** 0 to 1: the pairs of characters two texts share, whatever their numbers. */
export function similar(a: string, b: string): number {
  if (a === b) return 1;
  const x = pairs(a);
  const y = pairs(b);
  return (2 * shared(x, y)) / (x.size + y.size || 1);
}

/** 0 to 1.4: the numbers and characters two texts share, numbers by their values. */
export function similarRaw(a: string, b: string): number {
  if (a === b) return 1;
  const x = new Set(a.match(/\d+|[^\d\s]/g) ?? []);
  const y = new Set(b.match(/\d+|[^\d\s]/g) ?? []);
  return (1.4 * shared(x, y)) / (x.size + y.size || 1);
}

/** The first words of a paragraph or a card, without prices, dates and units. */
export function lead(text: string): string {
  return text
    .replace(/[\d,.:：¥$€%]+|[年月日天元张个台]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 10);
}

/** The first characters of a text, cut at a word's end. */
export function opening(text: string): string {
  const start = text.slice(0, OPENING_MAX);
  const end = start.lastIndexOf(' ');
  return text.length <= OPENING_MAX || text[OPENING_MAX] === ' ' || end < 2 ? start.trim() : start.slice(0, end);
}

function marks(text: string): Set<string> {
  return new Set(text.match(/\d[\d:.,]*|[^\d\s，。、,.]/g) ?? []);
}

/** The share of `a`'s numbers and characters that `b` has too. */
export function contained(a: string, b: string): number {
  const x = marks(a);
  return x.size === 0 ? 0 : shared(x, marks(b)) / x.size;
}

export function isMoney(text: string): boolean {
  return /[¥$€£￥元]/.test(text);
}
