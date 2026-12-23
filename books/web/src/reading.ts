/**
 * The owner's reading of the open book: places, marks and what was read. Every change is kept on this device first and
 * sent when the network allows, so reading never waits for the server and a phone in a tunnel loses nothing.
 */
import { timestampMs } from '@ziyixi/proto/protobuf/wkt';
import type { Place as PlaceMessage } from '@ziyixi/proto/books/ui/v1/library_pb';
import type { Mark as MarkMessage } from '@ziyixi/proto/books/ui/v1/reading_pb';
import { api } from './api.ts';
import { deviceName, keep, kept, type MarkColour } from './device.ts';
import { COLOURS, SLACK, type Outbox } from './outbox.ts';
import { mergeSpans, type Span } from './text.ts';

export interface Mark {
  /** `{mark}` of its name. */
  readonly id: string;
  readonly startBlock: string;
  readonly startOffset: number;
  readonly endBlock: string;
  readonly endOffset: number;
  readonly chapter: number;
  readonly page: number;
  readonly letter: number;
  readonly quote: string;
  readonly note: string;
  readonly colour: MarkColour;
}

export interface Place {
  readonly block: string;
  readonly offset: number;
  readonly chapter: number;
  readonly page: number;
  readonly letter: number;
  readonly finished: boolean;
  readonly device: string;
  /** When its page was turned to, in ms. */
  readonly at: number;
}

export const MARK_COLOURS = Object.keys(COLOURS) as readonly MarkColour[];
/** The words a mark keeps, which find it again after another conversion. */
export const QUOTE_MAX = 4000;
export const NOTE_MAX = 8000;

export function placeOf(message: PlaceMessage): Place {
  const { block, offset, chapter, page, letter, finished, device, readTime } = message;
  const at = readTime === undefined ? 0 : timestampMs(readTime);
  return { block, offset, chapter, page, letter, finished, device, at };
}

function markOf(message: MarkMessage): Mark {
  const { name, startBlock, startOffset, endBlock, endOffset, chapter, page, letter, quote, note, color } = message;
  const colour = MARK_COLOURS.find((each) => COLOURS[each] === color) ?? 'amber';
  const id = name.split('/').at(-1) ?? '';
  return { id, startBlock, startOffset, endBlock, endOffset, chapter, page, letter, quote, note, colour };
}

interface Snapshot {
  readonly places: Place[];
  readonly marks: Mark[];
  readonly spans: Span[];
}

const inOrder = (marks: readonly Mark[]): Mark[] => [...marks].sort((a, b) => a.letter - b.letter);

/** One book's reading, as this device knows it. */
export class Reading {
  readonly book: string;
  private readonly outbox: Outbox;
  places: Place[] = [];
  marks: Mark[] = [];
  spans: Span[] = [];
  /** Told when another device changed something, or the server's answer came. */
  onChange: () => void = () => undefined;

  constructor(book: string, outbox: Outbox) {
    this.book = book;
    this.outbox = outbox;
    this.take(kept<Snapshot>(`reading.${book}`) ?? { places: [], marks: [], spans: [] });
  }

  /** What the server said, under what this device has not sent yet. */
  private take({ places, marks, spans }: Snapshot): void {
    const waiting = this.outbox.marks(this.book);
    const mine = this.outbox.place(this.book);
    this.places = mine === null ? places : [mine, ...places.filter(({ device }) => device !== mine.device)];
    const known = marks.filter(({ id }) => !waiting.has(id));
    this.marks = inOrder([...known, ...[...waiting.values()].filter((mark) => mark !== null)]);
    this.spans = mergeSpans([...spans, ...this.spans], SLACK);
  }

  private store(): void {
    const { places, marks, spans } = this;
    keep(`reading.${this.book}`, { places, marks, spans } satisfies Snapshot);
  }

  /** Asks the server; without a network the device's own copy stays. */
  async refresh(): Promise<void> {
    const answer = await api.getReading({ name: `books/${this.book}/reading` });
    this.take({
      places: answer.places.map(placeOf),
      marks: answer.marks.map(markOf),
      spans: answer.stretches.map(({ startLetter, endLetter }): Span => [startLetter, endLetter]),
    });
    this.store();
    this.onChange();
  }

  /** The newest place on any device. */
  get last(): Place | null {
    return this.places.reduce<Place | null>((best, each) => (best === null || each.at > best.at ? each : best), null);
  }

  /** Where another device is, when it turned its page after this one did. */
  elsewhere(): Place | null {
    const { last } = this;
    return last === null || last.device === deviceName() ? null : last;
  }

  heard(places: Place[]): void {
    this.take({ places, marks: this.marks, spans: [] });
    this.store();
    this.onChange();
  }

  turned(place: Place, spans: readonly Span[], seconds: number): void {
    this.places = [place, ...this.places.filter(({ device }) => device !== place.device)];
    this.spans = mergeSpans([...this.spans, ...spans], SLACK);
    this.store();
    this.outbox.read(this.book, place, spans, seconds);
  }

  mark(id: string): Mark | undefined {
    return this.marks.find((each) => each.id === id);
  }

  putMark(mark: Mark): void {
    this.marks = inOrder([...this.marks.filter(({ id }) => id !== mark.id), mark]);
    this.store();
    this.outbox.change(this.book, mark, false);
  }

  dropMark(mark: Mark): void {
    this.marks = this.marks.filter(({ id }) => id !== mark.id);
    this.store();
    this.outbox.change(this.book, mark, true);
  }
}
