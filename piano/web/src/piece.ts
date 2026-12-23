/** What the app knows about a piece besides its file: how the owner looks at it, practises it and writes on it. */
import type { SheetPage } from './paper/read.ts';

export type Hands = 'both' | 'right' | 'left';

/** Lengths on a page are whole ten-thousandths of its width, on the wire and here: finer than any screen shows. */
export const UNIT = 10_000;

/** A point on a page, pages counted from 1. It stays true when a later release counts the bars differently. */
export interface Spot {
  readonly page: number;
  readonly x: number;
  readonly y: number;
}

/** A passage worth playing over and over, and how it went. */
export interface Passage {
  readonly id: string;
  /** The middle of its first and of its last bar. */
  readonly from: Spot;
  readonly to: Spot;
  readonly bpm: number;
  readonly rounds: number;
  /** When it was last practised, in milliseconds. */
  readonly at: number;
}

/** A line written with the pencil. It is never changed, only taken away. */
export interface Stroke {
  readonly id: string;
  readonly page: number;
  /** Where the first staff of its system begins: the line shows wherever that system does. */
  readonly system: number;
  readonly colour: Colour;
  readonly width: number;
  /** x, y after each other. */
  readonly points: readonly number[];
}
export type Colour = 'red' | 'blue' | 'grey';

/** Seconds practised: by bar, and by day (YYYY-MM-DD). */
export interface Count {
  readonly bars: readonly number[];
  readonly days: Readonly<Record<string, number>>;
}

export interface Piece {
  readonly id: string;
  readonly title: string;
  readonly composer: string;
  readonly kind: 'pdf' | 'pictures';
  /** How large each of its files is. */
  readonly sizes: readonly number[];
  readonly added: number;
  readonly opened: number;
  /** Its pages as this device read them, and with which reading; none until its files are here. */
  readonly pages: readonly SheetPage[];
  readonly reading: number;
  /** The pages read so far of a reading that has not come to its end, and which reading that is. */
  readonly begun?: { readonly pages: readonly SheetPage[]; readonly reading: number };
  /** Its first system as a small picture. */
  readonly cover: string;
  /** Rows a system is parted into on this device. */
  readonly parts: number;
  readonly bpm: number;
  readonly beats: number;
  readonly repeats: boolean;
  /** The bar the owner was at when it was closed. */
  readonly place: Spot | null;
  /** The number the print gives the first bar: 0 where the piece begins with an upbeat. */
  readonly first: number;
  readonly passages: readonly Passage[];
  readonly strokes: readonly Stroke[];
  /** What this device counted, and what the others did together. */
  readonly mine: Count;
  readonly others: Count;
  /** Which state of the notes the copy holds (Piece.notes_revision). */
  readonly revision: number;
  /** When one of its fields had last changed on the server, as this device last heard (Piece.update_time). */
  readonly heard: number;
  /** In the bin: when it goes for good. Null on the shelf. */
  readonly gone: number | null;
}

const NOTHING: Count = { bars: [], days: {} };

export const blankPiece: Omit<Piece, 'id' | 'title' | 'kind' | 'sizes' | 'added' | 'opened'> = {
  composer: '',
  pages: [],
  reading: 0,
  cover: '',
  parts: 1,
  bpm: 60,
  beats: 4,
  repeats: true,
  place: null,
  first: 1,
  passages: [],
  strokes: [],
  mine: NOTHING,
  others: NOTHING,
  revision: 0,
  heard: 0,
  gone: null,
};

export const newId = (): string => crypto.randomUUID();

/** The owner's own day of a moment. */
export function dayOf(at: number): string {
  const date = new Date(at);
  const two = (n: number): string => String(n).padStart(2, '0');
  return `${String(date.getFullYear())}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
}

export function together(one: Count, other: Count): Count {
  const bars = Array.from(
    { length: Math.max(one.bars.length, other.bars.length) },
    (_, k) => (one.bars[k] ?? 0) + (other.bars[k] ?? 0),
  );
  const days: Record<string, number> = { ...one.days };
  for (const [day, seconds] of Object.entries(other.days)) days[day] = (days[day] ?? 0) + seconds;
  return { bars, days };
}

/** How long the piece was practised, on all devices. */
export const practiceOf = ({ mine, others }: Piece): Count => together(mine, others);

/**
 * So many seconds are practice: a shorter visit to a piece only looked at it, and a day with less is none it was
 * practised on. A passage is kept from then on; a shorter one may have been chosen by mistake.
 */
export const WORTH = 30;

/** The days on which something was practised, with their seconds. */
export const practiceDays = ({ days }: Count): readonly (readonly [day: string, seconds: number])[] =>
  Object.entries(days).filter(([, seconds]) => seconds >= WORTH);

/** Adds practised seconds to some bars, evenly, and to the day. */
export function practised(piece: Piece, bars: readonly number[], seconds: number, at: number): Piece {
  if (bars.length === 0 || seconds <= 0) return piece;
  const each = seconds / bars.length;
  const next = [...piece.mine.bars];
  for (const bar of bars) {
    while (next.length <= bar) next.push(0);
    next[bar] = Math.round(((next[bar] ?? 0) + each) * 10) / 10;
  }
  const day = dayOf(at);
  const days = { ...piece.mine.days, [day]: Math.round((piece.mine.days[day] ?? 0) + seconds) };
  return { ...piece, mine: { bars: next, days } };
}
