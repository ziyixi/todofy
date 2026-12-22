/** Takes files in: opens them, reads their pages and makes a piece of each PDF, or of pictures chosen together. */
import { FILES_MAX_BYTES, PICTURES_MAX } from '../../worker/src/limits.ts';
import { magnify } from './layout.ts';
import { blankPiece, newId, type Piece } from './piece.ts';
import { readPages, type SheetPage } from './paper/read.ts';
import { pictures, type Source } from './paper/source.ts';
import { PaperError, pdf } from './paper/pdf.ts';
import { Strips } from './reader/strips.ts';
import { scoreOf } from './score.ts';
import type { OnPage, Read } from './sync/sync.ts';

export interface Parcel {
  readonly title: string;
  readonly kind: Piece['kind'];
  readonly files: readonly File[];
}

/** Counts the ways to read a page: a release that reads better raises it, and every page is read again. */
export const READING = 3;

const COVER = { width: 640, height: 170 };

export async function sourceOf(kind: Piece['kind'], files: readonly ArrayBuffer[]): Promise<Source> {
  return kind === 'pdf' ? pdf(files[0] ?? new ArrayBuffer(0)) : pictures(files.map((file) => new Blob([file])));
}

/** A file's name as a piece's title: no ending, no underscores, none of the numbers IMSLP puts in front. */
export function titleOf(name: string): string {
  const plain = name
    .replace(/\.[a-z0-9]{2,5}$/i, '')
    .replace(/^IMSLP\d+[-_ ]+(?:PMLP\d+[-_ ]+)?/i, '')
    .replace(/[_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return plain === '' ? '没有名字的谱' : plain.slice(0, 120);
}

const isPdf = (file: File): boolean => file.type === 'application/pdf' || /\.pdf$/i.test(file.name);
const isPicture = (file: File): boolean => !isPdf(file) && file.type.startsWith('image/');

/** Whether a file can be a score, or pages of one. */
export const fits = (file: File): boolean => isPdf(file) || isPicture(file);

/** What the chosen files are: every PDF a piece of its own, all pictures together one more. */
export function parcels(chosen: readonly File[]): Parcel[] {
  const all: Parcel[] = chosen.filter(isPdf).map((file) => ({ title: titleOf(file.name), kind: 'pdf', files: [file] }));
  const images = chosen.filter(isPicture);
  const [first] = images;
  if (first !== undefined) all.push({ title: titleOf(first.name), kind: 'pictures', files: images });
  return all;
}

const inMb = (bytes: number): string => `${Math.ceil(bytes / 1024 / 1024)} MB`;

/**
 * Reads the files of a parcel. More than the server takes is refused before that: on the shelf it would stand on this
 * device alone, and what is written on it in no backup.
 */
export async function contentsOf({ files }: Parcel): Promise<ArrayBuffer[]> {
  if (files.length > PICTURES_MAX)
    throw new PaperError(`一份谱最多 ${PICTURES_MAX} 张图片，这里有 ${files.length} 张。分成几份再放进来。`);
  const size = files.reduce((sum, file) => sum + file.size, 0);
  if (size > FILES_MAX_BYTES)
    throw new PaperError(`一份谱最多 ${inMb(FILES_MAX_BYTES)}，这份有 ${inMb(size)}。分成几份再放进来。`);
  return Promise.all(files.map((file) => file.arrayBuffer()));
}

/** The piece's first bars, small. */
async function coverOf(pages: readonly SheetPage[], source: Source): Promise<string> {
  const score = scoreOf(pages);
  const [system] = score.systems;
  if (system === undefined) return '';
  const { panes } = magnify(score, { width: COVER.width, height: COVER.height }, [0, Math.min(2, system.count - 1)]);
  const row = panes[0]?.[0];
  if (row === undefined) return '';
  const canvas = await new Strips(source, score).row(row, 1);
  return canvas.toDataURL('image/png');
}

/** Finds the systems and bars of every page that is not `known` yet, and draws the piece's cover. */
export async function readScore(
  kind: Piece['kind'],
  files: readonly ArrayBuffer[],
  known: readonly SheetPage[],
  onPage: OnPage,
): Promise<Read> {
  const source = await sourceOf(kind, files);
  try {
    const pages = await readPages(source, known, (read) => onPage(read, source.count));
    return { pages, cover: await coverOf(pages, source), reading: READING };
  } finally {
    source.close();
  }
}

/** Every picture is opened once: one the browser cannot draw is refused before it stands on the shelf. */
async function check(source: Source): Promise<void> {
  try {
    for (let page = 0; page < source.count; page++) await source.ratio(page);
  } catch {
    throw new PaperError('这张图片打不开，换成 JPG 或 PNG 再试。');
  }
}

/**
 * Makes a piece of a parcel, called what the file says it is, or else what the file is called. Its pages are read when it
 * is on the shelf: a book takes minutes, and an app that is put away meanwhile must not lose it.
 */
export async function takeIn({ title, kind }: Parcel, files: readonly ArrayBuffer[]): Promise<Piece> {
  const source = await sourceOf(kind, files);
  try {
    if (kind === 'pictures') await check(source);
    const names = await source.names();
    const now = Date.now();
    return {
      ...blankPiece,
      id: newId(),
      title: names.title === '' ? title : names.title,
      composer: names.composer,
      kind,
      sizes: files.map(({ byteLength }) => byteLength),
      added: now,
      opened: now,
    };
  } finally {
    source.close();
  }
}
