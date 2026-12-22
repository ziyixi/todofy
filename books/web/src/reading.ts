/**
 * The owner's reading of the open book: places, marks and what was read. Every change is kept on this device first and
 * sent when the network allows, so reading never waits for the server and a phone in a tunnel loses nothing.
 */
import { create } from '@ziyixi/proto/protobuf';
import { timestampMs } from '@ziyixi/proto/protobuf/wkt';
import type { Place as PlaceMessage } from '@ziyixi/proto/books/ui/v1/library_pb';
import { PlaceSchema } from '@ziyixi/proto/books/ui/v1/library_pb';
import { Mark_Color, MarkSchema, type Mark as MarkMessage } from '@ziyixi/proto/books/ui/v1/reading_pb';
import { api, passing } from './api.ts';
import { deviceName, keep, kept, type MarkColour } from './device.ts';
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

const COLOURS: Readonly<Record<MarkColour, Mark_Color>> = {
  amber: Mark_Color.AMBER,
  green: Mark_Color.GREEN,
  blue: Mark_Color.BLUE,
  rose: Mark_Color.ROSE,
};
export const MARK_COLOURS = Object.keys(COLOURS) as readonly MarkColour[];
/** Letters between two stretches that still count as read. */
const SLACK = 40;
/** What one RecordReading takes. */
const STRETCHES = 200;
const SECONDS = 3600;
const YEAR = 31_536_000;
/** The words a mark keeps, which find it again after another conversion. */
export const QUOTE_MAX = 4000;
export const NOTE_MAX = 8000;

const READ_WAIT = 5000;
const MARK_WAIT = 400;
const RETRY_WAIT = 30_000;

interface Read {
  readonly kind: 'read';
  readonly book: string;
  readonly day: string;
  place: Place;
  spans: Span[];
  seconds: number;
}
interface Change {
  readonly kind: 'mark';
  readonly book: string;
  mark: Mark;
  gone: boolean;
}
type Entry = Read | Change;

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

const markMessage = (book: string, { id, colour, ...rest }: Mark): MarkMessage =>
  create(MarkSchema, { ...rest, name: `books/${book}/marks/${id}`, color: COLOURS[colour] });

export const dayOf = (at: number): string => {
  const date = new Date(at);
  const two = (value: number): string => String(value).padStart(2, '0');
  return `${String(date.getFullYear())}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
};

async function sendRead({ book, day, place, spans, seconds }: Read): Promise<Place[]> {
  const rounds = Math.max(1, Math.ceil(spans.length / STRETCHES), Math.ceil(seconds / SECONDS));
  let places: Place[] = [];
  for (let k = 0; k < rounds; k++) {
    const answer = await api.recordReading({
      name: `books/${book}/reading`,
      place: create(PlaceSchema, {
        block: place.block,
        offset: place.offset,
        chapter: place.chapter,
        page: place.page,
        letter: place.letter,
        finished: place.finished,
        device: place.device,
      }),
      stretches: spans
        .slice(k * STRETCHES, (k + 1) * STRETCHES)
        .map(([startLetter, endLetter]) => ({ startLetter, endLetter })),
      readSeconds: Math.min(SECONDS, Math.max(0, Math.round(seconds) - k * SECONDS)),
      ageSeconds: Math.min(YEAR, Math.max(0, Math.round((Date.now() - place.at) / 1000))),
      day,
    });
    places = answer.places.map(placeOf);
  }
  return places;
}

async function sendMark({ book, mark, gone }: Change): Promise<void> {
  if (gone) await api.deleteMark({ name: `books/${book}/marks/${mark.id}` });
  else await api.updateMark({ mark: markMessage(book, mark), allowMissing: true });
}

/** What waits to be sent, oldest first, kept on this device until the server has it. */
export class Outbox {
  private entries: Entry[] = kept<Entry[]>('outbox') ?? [];
  private sending: Entry | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** Told the places the server answers, and why it refused a change for good. */
  onPlaces: (book: string, places: Place[]) => void = () => undefined;
  onRefused: (error: unknown) => void = () => undefined;

  private store(): void {
    const all = this.sending === null ? this.entries : [this.sending, ...this.entries];
    keep('outbox', all.length === 0 ? null : all);
  }

  private soon(wait: number): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.flush(), wait);
  }

  /** The place this device turned to that the server may not know yet. */
  place(book: string): Place | null {
    const all = this.sending === null ? this.entries : [this.sending, ...this.entries];
    return all.findLast((each): each is Read => each.kind === 'read' && each.book === book)?.place ?? null;
  }

  /** The changes of a book's marks that the server may not have yet, by the mark's id. */
  marks(book: string): Map<string, Mark | null> {
    const all = this.sending === null ? this.entries : [this.sending, ...this.entries];
    const changes = all.filter((each): each is Change => each.kind === 'mark' && each.book === book);
    return new Map(changes.map(({ mark, gone }) => [mark.id, gone ? null : mark]));
  }

  read(book: string, place: Place, spans: readonly Span[], seconds: number): void {
    const day = dayOf(place.at);
    const same = this.entries.find(
      (each): each is Read => each.kind === 'read' && each.book === book && each.day === day,
    );
    if (same === undefined)
      this.entries.push({ kind: 'read', book, day, place, spans: mergeSpans(spans, SLACK), seconds });
    else {
      same.place = place;
      same.spans = mergeSpans([...same.spans, ...spans], SLACK);
      same.seconds += seconds;
    }
    this.store();
    this.soon(READ_WAIT);
  }

  change(book: string, mark: Mark, gone: boolean): void {
    const same = this.entries.find(
      (each): each is Change => each.kind === 'mark' && each.book === book && each.mark.id === mark.id,
    );
    if (same === undefined) this.entries.push({ kind: 'mark', book, mark, gone });
    else Object.assign(same, { mark, gone });
    this.store();
    this.soon(MARK_WAIT);
  }

  private async send(entry: Entry): Promise<void> {
    if (entry.kind === 'mark') return sendMark(entry);
    this.onPlaces(entry.book, await sendRead(entry));
  }

  /** Sends what waits; what fails for want of a network waits for the next time. */
  async flush(): Promise<void> {
    clearTimeout(this.timer);
    if (this.sending !== null) return;
    for (let entry = this.entries.shift(); entry !== undefined; entry = this.entries.shift()) {
      this.sending = entry;
      let later = false;
      try {
        await this.send(entry);
      } catch (error) {
        later = passing(error);
        if (!later) this.onRefused(error);
      }
      this.sending = null;
      if (later) this.entries.unshift(entry);
      this.store();
      if (later) {
        this.soon(RETRY_WAIT);
        return;
      }
    }
  }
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
