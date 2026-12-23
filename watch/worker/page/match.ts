/**
 * Finding a block again by its fingerprint (../../docs/design.md §5, "Finding a block again"). The selector kept with
 * it is tried first and trusted when what stands beside it still fits; else every block of the page is scored. A block
 * is taken only when it is clearly the one: like it enough, known by the texts beside it, and ahead of the next. In
 * between the owner is asked, and below that the block is lost; a neighbour is never read in its place.
 */
import type { Fingerprint, FoundHow, Label } from '../src/page-types.ts';
import { besidesDate, blocks, isVisible, rectOf } from './blocks.ts';
import { fingerprint } from './fingerprint.ts';
import { contained, isMoney, lead, NEXT_MAX, similar, similarRaw, textOf } from './text.ts';

/** Chosen on redesigned synthetic pages (./test/pages); design.md §5 has what they measured. */
const SCORE_SURE = 0.58;
const SCORE_ASK = 0.42;
const KNOWN_SURE = 0.6;
const KNOWN_MIN = 0.3;
const IDENTITY_SURE = 0.6;
const WORDS_MIN = 0.3;
const MARGIN = 0.03;
const PART_BEHIND = 0.08;
/** A text longer than this is known by its own words; a shorter one by what stands beside it. */
const LONG_TEXT = 14;
const NAME_MIN = 3;
/** A redesign may put a badge before a card's title: the name is looked for in so many characters. */
const NAME_WITHIN = 60;

interface Candidate {
  readonly e: Element;
  readonly now: Fingerprint;
  readonly score: number;
  /** 0 to 1: how well the texts that name the block fit. */
  readonly known: number;
  /** 0 to 1: the same, with the numbers in them (07:20 and 13:10 are two ferries). */
  readonly identity: number;
}

export interface Match {
  readonly how: FoundHow;
  readonly e: Element | null;
  /** The likeliest blocks, the best first. */
  readonly near: readonly Element[];
}

function best(values: readonly number[]): number {
  return Math.max(0, ...values);
}

function nearest(labels: readonly Label[]): Label[] {
  return labels.filter((label) => label.d === labels[0]?.d);
}

/** Whether the nearest label fits: a number beside "average wait" is never taken for the "places left". */
function sameNeighbour(a: readonly Label[], b: readonly Label[]): number {
  if (a.length === 0) return 0.5;
  if (b.length === 0) return 0;
  const near = nearest(a);
  const touching = best(near.map((x) => best(nearest(b).map((y) => similar(x.t, y.t)))));
  const anywhere = Math.min(...near.slice(0, 2).map((x) => best(b.map((y) => similar(x.t, y.t)))));
  return Math.min(touching, anywhere + 0.15);
}

/** How alike two blocks' labels are, the near ones counting more. */
function labelsAlike(a: readonly Label[], b: readonly Label[]): number {
  if (a.length === 0) return b.length === 0 ? 1 : 0.4;
  let got = 0;
  let all = 0;
  for (const x of a) {
    const weight = 1 / x.d;
    const fits = b.map(
      (y) => (0.6 * similar(x.t, y.t) + 0.4 * similarRaw(x.raw, y.raw)) * (1 - 0.12 * Math.abs(x.d - y.d)),
    );
    all += weight;
    got += weight * best(fits);
  }
  return got / all;
}

function knownAs(a: Fingerprint, b: Fingerprint): number {
  const labels = Math.min(labelsAlike(a.labels, b.labels), sameNeighbour(a.labels, b.labels));
  if (a.kind === 'text' && a.text.length > LONG_TEXT) {
    const [x, y] = [lead(a.text), lead(b.text)];
    const [short, long] = [a.text.length, b.text.length].sort((p, q) => p - q) as [number, number];
    const words = Math.max(x !== '' && y !== '' ? similar(x, y) * 0.9 : 0, 0.9 * similar(a.text, b.text) - 0.1);
    return Math.min(1, (1.6 * short) / long) * words;
  }
  if (a.kind !== 'picture') return labels;
  if (a.id !== '' && a.id === b.id) return 1;
  return a.head !== '' && similar(a.head, b.head) > 0.9 && a.tag === b.tag ? Math.max(labels, 0.7) : labels;
}

/** How well one name fits another; another number in it ("No. 12", "No. 30") names another thing. */
function namesAlike(a: string, b: string): number {
  const numbers = (name: string) => (name.match(/\d[\d:.,]*/g) ?? []).join(' ');
  return ((contained(a, b) + contained(b, a)) / 2) * (numbers(a) === numbers(b) ? 1 : 0.6);
}

function sameName(a: Fingerprint, b: Fingerprint): number {
  if (a.name === b.name) return 1;
  if (a.name.length >= 4 && b.text.slice(0, NAME_WITHIN).includes(a.name)) return 0.9;
  return 0.8 * namesAlike(a.name, b.name);
}

/**
 * Whether a block names itself: a long text does, and so does a short one with a part that is no value (a table row). The
 * month or the weekday of a date is part of its value.
 */
function isNamed(print: Fingerprint): boolean {
  if (print.kind === 'text' && print.text.length > LONG_TEXT) return true;
  if (print.kind !== 'date' || besidesDate(print.name) === '') return false;
  return /^\P{N}{2,}$/u.test(print.name) && print.name.length < print.text.length;
}

/** Whether two blocks are the same thing by name: a cell by its row and column, a card by its title. */
function sameIdentity(a: Fingerprint, b: Fingerprint): number {
  if (isNamed(a)) return sameName(a, b);
  const names = nearest(a.labels).slice(0, 2);
  if (names.length === 0) return a.kind === 'text' ? contained(a.text, b.text) : 0.5;
  const near = b.labels[0]?.d;
  const fits = names.map((x) => best(b.labels.map((y) => (y.d === near ? 1 : 0.5) * namesAlike(x.raw, y.raw))));
  const mean = fits.reduce((sum, fit) => sum + fit, 0) / fits.length;
  return (mean + Math.min(...fits)) / 2;
}

/** Whether `b` is one of the things that stood beside `a`: another item of its list, or part of one. */
function isNeighbour(a: Fingerprint, b: Fingerprint): boolean {
  if (b.name.length < NAME_MIN || a.text.startsWith(b.name)) return false;
  return a.labels.some((label) => label.raw.startsWith(b.name));
}

/** Whether a block of `b`'s kind can be what `a` was at all. */
function comparable(a: Fingerprint, b: Pick<Fingerprint, 'kind' | 'text'>): boolean {
  if ((a.kind === 'picture') !== (b.kind === 'picture')) return false;
  if (a.kind !== 'number' && a.kind !== 'date') return true;
  if (a.kind === b.kind) return isMoney(a.text) === isMoney(b.text);
  // A value that is a word for now ("sold out"), or another way to write it.
  return a.text.length <= LONG_TEXT && b.text.length <= LONG_TEXT;
}

function classesAlike(a: readonly string[], b: readonly string[]): number {
  if (a.length + b.length === 0) return 0.5;
  return (2 * a.filter((name) => b.includes(name)).length) / (a.length + b.length);
}

/** 0 to 1: how alike two blocks are, over everything a fingerprint holds. */
function alike(a: Fingerprint, b: Fingerprint): number {
  const value = a.kind === 'number' || a.kind === 'date';
  const near = (x: number, y: number, range: number) => Math.max(0, 1 - Math.abs(x - y) / range);
  const area = (print: Fingerprint) => Math.log(print.w * print.h + 1e-3);
  const words =
    value || a.kind === 'picture'
      ? similar(a.shape, b.shape)
      : 0.6 * similar(a.text, b.text) + 0.4 * similarRaw(lead(a.text), lead(b.text));
  const parts: readonly (readonly [number, number])[] = [
    [value ? 0.42 : 0.3, labelsAlike(a.labels, b.labels)],
    [value ? 0.14 : 0.32, words],
    [0.1, a.head !== '' && b.head !== '' ? similar(a.head, b.head) : 0.5],
    [0.06, a.id === '' && b.id === '' ? 0.5 : Number(a.id === b.id)],
    [0.05, Number(a.tag === b.tag)],
    [0.05, classesAlike(a.cls, b.cls)],
    [0.08, near(Math.log(a.fs), Math.log(b.fs), 0.8)],
    [0.06, near(a.x, b.x, 0.6)],
    [0.05, near(a.y, b.y, 0.5)],
    [0.09, near(area(a), area(b), 2.5)],
  ];
  const total = parts.reduce((sum, [weight]) => sum + weight, 0);
  return parts.reduce((sum, [weight, part]) => sum + weight * part, 0) / total;
}

/** Every block that may be the one, the likeliest first. */
function rank(print: Fingerprint): Candidate[] {
  const out: Candidate[] = [];
  for (const { e, kind } of blocks()) {
    if (!comparable(print, { kind, text: textOf(e) })) continue;
    const now = fingerprint(e);
    const known = knownAs(print, now);
    if (known < KNOWN_MIN || isNeighbour(print, now)) continue;
    const identity = sameIdentity(print, now);
    const score = alike(print, now) * (0.6 + 0.15 * Math.min(1, known) + 0.25 * identity);
    out.push({ e, now, score, known, identity });
  }
  return out.sort((a, b) => b.score - a.score);
}

function related(a: Element, b: Element): boolean {
  return a.contains(b) || b.contains(a);
}

/** What shows at a selector: an element that is hidden now has given its place to another. */
function atSelector(selector: string): Element | null {
  try {
    const e = document.querySelector(selector);
    return e !== null && isVisible(e, rectOf(e)) ? e : null;
  } catch {
    return null;
  }
}

/**
 * Whether an element is the one that stood after the block, which is gone, so that the rest of its list moved up. When
 * only its text became the same as the next one's, the next one still follows it.
 */
function tookItsPlace(print: Fingerprint, now: Fingerprint): boolean {
  if (print.next === '' || now.next === print.next) return false;
  if (now.kind !== print.kind && now.next === '') return true;
  if (now.name.length >= NAME_MIN && !print.text.startsWith(now.name) && print.next.startsWith(now.name)) return true;
  const fits = (text: string) => Math.min(contained(text, now.text), contained(now.text.slice(0, NEXT_MAX), text));
  const next = fits(print.next);
  return next >= 0.6 && next > fits(print.text.slice(0, NEXT_MAX)) + 0.05;
}

/** Whether the block, once where `now` is, stands somewhere else: one of `others` fits what it was better. */
function movedAway(print: Fingerprint, now: Fingerprint, identity: number, others: readonly Candidate[]): boolean {
  if (others.some((other) => other.identity >= 0.8 && other.identity > identity + 0.15)) return true;
  // Something was put in before it, or the list was put in another order.
  const asWell = others.filter((other) => other.identity >= identity - 0.1);
  const pushed = (other: Candidate) => other.now.kind === print.kind && other.now.next === print.next;
  if (now.kind !== print.kind && now.next !== print.next && asWell.some(pushed)) return true;
  return now.text !== print.text && asWell.some((other) => other.now.text === print.text);
}

/**
 * Whether the element at the block's old place is still it: the texts beside it fit, or it stands where it stood and
 * looks as it did. Unless another block carries the very names it had: then it moved, and something else took its place.
 */
function stillThere(print: Fingerprint, e: Element, ranked: readonly Candidate[]): boolean {
  const now = fingerprint(e);
  if (!comparable(print, now) || tookItsPlace(print, now)) return false;
  const identity = sameIdentity(print, now);
  const others = ranked.filter((other) => other.e !== e && !related(other.e, e));
  if (movedAway(print, now, identity, others)) return false;
  const standsSame = Math.abs(now.y - print.y) < 0.06;
  if (standsSame && now.text !== '' && now.text === print.text) return true;
  // The parts of one box have the same texts beside them: another text must stand where the old one did.
  if (identity >= 0.75) return standsSame || similar(print.shape, now.shape) >= WORDS_MIN;
  const looksSame = now.tag === print.tag && Math.abs(now.fs - print.fs) < 1 && Math.abs(now.x - print.x) < 0.05;
  const fits = print.labels.length === 0 || identity >= 0.4 || print.kind === 'text';
  return looksSame && standsSame && Math.abs(now.h - print.h) < 12 && fits;
}

/** Whether what is found elsewhere reads like the block did: the same kind of value, and words or units in common. */
function readsAlike(a: Fingerprint, b: Fingerprint): boolean {
  if (a.kind !== b.kind) return false;
  return a.kind === 'date' || a.kind === 'picture' || similar(a.shape, b.shape) >= WORDS_MIN;
}

/** Whether the likeliest block is the one, given the `others` that it neither holds nor is part of. */
function isSure(print: Fingerprint, first: Candidate, others: readonly Candidate[]): boolean {
  const reads = (candidate: Candidate) => candidate.now.kind === print.kind && candidate.now.text === print.text;
  if (reads(first) && first.identity >= 0.75 && !others.some(reads)) return true;
  const ahead = first.score - (others[0]?.score ?? 0);
  const fits = first.known >= KNOWN_SURE && first.identity >= IDENTITY_SURE && first.score >= SCORE_SURE;
  return fits && ahead >= MARGIN && readsAlike(print, first.now);
}

/** The likeliest block, or a part of it that reads more like the block did ("5,600", not "5,600, let"). */
function tightest(print: Fingerprint, ranked: readonly Candidate[]): Candidate | undefined {
  const [first] = ranked;
  if (first === undefined) return undefined;
  const fits = (candidate: Candidate) => similar(print.shape, candidate.now.shape);
  const parts = ranked.filter((part) => first.e.contains(part.e) && part.score >= first.score - PART_BEHIND);
  return parts.reduce((a, b) => (b.now.kind === print.kind && fits(b) > fits(a) ? b : a), first);
}

/** Finds the block of `print`, which stood at `selector`. */
export function locate(print: Fingerprint, selector: string): Match {
  const ranked = rank(print);
  const old = atSelector(selector);
  if (old !== null && stillThere(print, old, ranked)) return { how: 'selector', e: old, near: [old] };
  const first = tightest(print, ranked);
  if (first === undefined || first.score < SCORE_ASK) return { how: 'lost', e: null, near: [] };
  const others = ranked.filter((other) => !related(other.e, first.e));
  if (isSure(print, first, others)) return { how: 'matched', e: first.e, near: [first.e] };
  const near = [first, ...ranked.filter((other) => other !== first)].slice(0, 3);
  return { how: 'ask', e: null, near: near.map((candidate) => candidate.e) };
}
