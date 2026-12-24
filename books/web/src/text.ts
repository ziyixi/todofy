/** A converted book as the reader takes it (books-convert's files.py writes these files), and the questions asked of it. */
import { fetchFile } from './again.ts';

export interface Chapter {
  /** Its file. */
  readonly f: string;
  /** Its title. */
  readonly t: string;
  /** Its first and last page in the file. */
  readonly p: number;
  readonly p1: number;
  /** How many letters it has, and how many come before it. */
  readonly n: number;
  readonly s: number;
  /** The number of its first block; blocks are numbered over the whole book. */
  readonly b: number;
}

/** A line of the contents. */
export type Heading = readonly [
  level: number,
  title: string,
  chapter: number,
  block: string,
  page: number,
  letter: number,
];
/** A block's words, for the search. */
export type Words = readonly [chapter: number, block: string, page: number, words: string];

export interface Manifest {
  readonly title: string;
  readonly author: string;
  readonly lang: string;
  /** A page's number in the file less this is the number printed on it. */
  readonly offset: number;
  readonly chapters: readonly Chapter[];
  readonly toc: readonly Heading[];
  /** How many letters the book has. */
  readonly n: number;
  readonly pages: number;
}

export interface Text extends Manifest {
  /** `{book}` of `books/{book}`. */
  readonly id: string;
  readonly revision: number;
}

export const bookId = (name: string): string => name.replace(/^books\//, '');
export const fileUrl = (id: string, revision: number, path: string): string =>
  `/files/${id}/${String(revision)}/${path}`;

const files = new Map<string, Promise<unknown>>();

/** A converted file, asked for once while the book is open: it never changes under its address. */
function load<T>(url: string): Promise<T> {
  let answer = files.get(url);
  if (answer === undefined) {
    answer = fetchFile(url).then((response) => {
      if (!response.ok) throw new Error(`HTTP ${String(response.status)}`);
      return response.json();
    });
    answer.catch(() => files.delete(url));
    files.set(url, answer);
  }
  return answer as Promise<T>;
}

/** Forgets the files of the books that were open. */
export const forgetFiles = (): void => files.clear();

const asked = <T>(text: Text, path: string): Promise<T> => load<T>(fileUrl(text.id, text.revision, path));

export async function openText(id: string, revision: number): Promise<Text> {
  const manifest = await load<Manifest>(fileUrl(id, revision, 'book.json'));
  return { ...manifest, id, revision };
}

/** A chapter's blocks as HTML, one string for each. */
export async function chapterRows(text: Text, chapter: number): Promise<readonly string[]> {
  const file = text.chapters[chapter]?.f;
  return file === undefined ? [] : asked<readonly string[]>(text, file);
}

export const wordsOf = (text: Text): Promise<readonly Words[]> => asked<readonly Words[]>(text, 'find.json');
export const pagePicture = (text: Text, page: number): string =>
  fileUrl(text.id, text.revision, `p/${String(page)}.webp`);

export const blockNumber = (id: string): number => Number(id.slice(1));

/** The last chapter for which `begins` holds; the first one when it holds for none. */
function lastChapter(text: Text, begins: (chapter: Chapter) => boolean): number {
  let at = text.chapters.length - 1;
  while (at > 0) {
    const chapter = text.chapters[at];
    if (chapter !== undefined && begins(chapter)) break;
    at--;
  }
  return Math.max(at, 0);
}
export const chapterOfBlock = (text: Text, block: string): number =>
  lastChapter(text, (chapter) => chapter.b <= blockNumber(block));
export const chapterAt = (text: Text, letter: number): number => lastChapter(text, (chapter) => chapter.s <= letter);

/** The first chapter that has something of a page of the file; the last one when none has. */
export function chapterOfPage(text: Text, page: number): number {
  const at = text.chapters.findIndex((chapter) => chapter.p1 >= page);
  return at < 0 ? text.chapters.length - 1 : at;
}

/** About which page of the file a letter of the book stands on: headings and chapters say their page, a line between. */
export function pageAt(text: Text, letter: number): number {
  let [from, page] = [0, 1];
  let [to, next] = [text.n, text.pages];
  const known = (at: number, there: number): void => {
    if (at <= letter && at >= from) [from, page] = [at, there];
    else if (at > letter && at < to) [to, next] = [at, there];
  };
  for (const { s, n, p, p1 } of text.chapters) {
    known(s, p);
    known(s + n, p1);
  }
  for (const heading of text.toc) known(heading[5], heading[4]);
  return Math.round(page + share(letter - from, to - from) * Math.max(0, next - page));
}

/** The number printed on a page of the file; null before the first numbered one. */
export const printed = (text: Pick<Manifest, 'offset'>, page: number): number | null =>
  page - text.offset > 0 ? page - text.offset : null;

/** The printed numbers a book has, from the first to the last; null when nobody knows them. */
export function printedPages(text: Pick<Manifest, 'offset' | 'pages'>): readonly [first: number, last: number] | null {
  const last = printed(text, text.pages);
  return last === null ? null : [Math.max(1, 1 - text.offset), last];
}

/** Where a page of the file is among the printed ones, in words. */
export function pageWords(text: Pick<Manifest, 'offset' | 'pages'>, page: number): string {
  const pages = printedPages(text);
  if (page < 1) return '去第几页';
  if (pages === null) return `第 ${String(page)} / ${String(text.pages)} 张`;
  const number = printed(text, page);
  return number === null ? `正文前第 ${String(page)} 页` : `第 ${String(number)} / ${String(pages[1])} 页`;
}

export const share = (part: number, whole: number): number => (whole > 0 ? Math.min(1, Math.max(0, part / whole)) : 0);

/** How far, in words. */
export function percent(part: number): string {
  if (part <= 0) return '0%';
  if (part < 0.01) return '不到 1%';
  return `${String(Math.min(99, Math.round(part * 100)))}%`;
}

export const clamp = (value: number, least: number, most: number): number => Math.max(least, Math.min(most, value));

export type Span = readonly [from: number, to: number];

/** Spans in order, none touching another; gaps up to `slack` letters count as read. */
export function mergeSpans(spans: readonly Span[], slack = 0): Span[] {
  const merged: [number, number][] = [];
  for (const [from, to] of [...spans].sort((a, b) => a[0] - b[0])) {
    const last = merged.at(-1);
    if (last !== undefined && from <= last[1] + slack) last[1] = Math.max(last[1], to);
    else merged.push([from, to]);
  }
  return merged;
}

/** How much of `[from, to)` the spans cover, 0 to 1. */
export function covered(spans: readonly Span[], from: number, to: number): number {
  const read = spans.reduce((sum, [a, b]) => sum + Math.max(0, Math.min(b, to) - Math.max(a, from)), 0);
  return share(read, Math.max(1, to - from));
}

/** One paragraph of a book that holds the words. */
export interface Hit {
  readonly chapter: number;
  readonly block: string;
  readonly page: number;
  readonly letter: number;
  readonly before: string;
  readonly match: string;
  readonly after: string;
}

const AROUND = 46;

function hitOf(row: Words, start: number, at: number, length: number): Hit {
  const [chapter, block, page, words] = row;
  const from = Math.max(0, at - AROUND);
  const to = Math.min(words.length, at + length + AROUND * 2);
  return {
    chapter,
    block,
    page,
    letter: start + at,
    before: `${from > 0 ? '…' : ''}${words.slice(from, at)}`,
    match: words.slice(at, at + length),
    after: `${words.slice(at + length, to)}${to < words.length ? '…' : ''}`,
  };
}

/** Every block that holds the words, in the book's order; when none does, those that hold each word somewhere. */
export function find(rows: readonly Words[], query: string): Hit[] {
  const wanted = query.trim().toLowerCase();
  if (wanted === '') return [];
  const parts = wanted.split(/\s+/);
  const whole: Hit[] = [];
  const loose: Hit[] = [];
  let start = 0;
  for (const row of rows) {
    const words = row[3].toLowerCase();
    const at = words.indexOf(wanted);
    if (at >= 0) whole.push(hitOf(row, start, at, wanted.length));
    else if (parts.length > 1 && parts.every((part) => words.includes(part)))
      loose.push(hitOf(row, start, words.indexOf(parts[0] ?? ''), parts[0]?.length ?? 0));
    start += row[3].length;
  }
  return whole.length > 0 ? whole : loose;
}
