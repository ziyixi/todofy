/**
 * What this device still has to tell the server: places, what was read, and changes of marks, kept on the device until
 * the server has them.
 *
 * Every window of the page works on the same list, so it is read anew before each change and each send, and what was
 * sent is taken out by its own ID: a newer state that came meanwhile has another one. What was read adds to the day, so
 * it must count once however often it is sent: it is closed before it is sent first, and its ID is the request's.
 */
import { create } from '@ziyixi/proto/protobuf';
import { PlaceSchema, type Place as PlaceMessage } from '@ziyixi/proto/books/ui/v1/library_pb';
import { Mark_Color, MarkSchema, type Mark as MarkMessage } from '@ziyixi/proto/books/ui/v1/reading_pb';
import { api, ApiError, unreachable } from './api.ts';
import { keep, kept, type MarkColour } from './device.ts';
import type { Mark, Place } from './reading.ts';
import { mergeSpans, type Span } from './text.ts';

export const COLOURS: Readonly<Record<MarkColour, Mark_Color>> = {
  amber: Mark_Color.AMBER,
  green: Mark_Color.GREEN,
  blue: Mark_Color.BLUE,
  rose: Mark_Color.ROSE,
};
/** Letters between two stretches that still count as read. */
export const SLACK = 40;
/** What one RecordReading takes. */
const STRETCHES = 200;
const SECONDS = 3600;
const YEAR = 31_536_000;

const READ_WAIT = 5000;
const MARK_WAIT = 400;
/** After a send that failed; twice as long after each more, up to the longest. */
const RETRY_WAIT = 30_000;
const RETRY_LONGEST = 600_000;

interface Read {
  readonly kind: 'read';
  readonly id: string;
  readonly book: string;
  readonly day: string;
  readonly place: Place;
  readonly spans: readonly Span[];
  readonly seconds: number;
  /** It was sent, or is about to be: what is read from now on goes into another one. */
  readonly closed?: true;
}
interface Change {
  readonly kind: 'mark';
  readonly id: string;
  readonly book: string;
  readonly mark: Mark;
  readonly gone: boolean;
}
type Entry = Read | Change;

export const dayOf = (at: number): string => {
  const date = new Date(at);
  const two = (value: number): string => String(value).padStart(2, '0');
  return `${String(date.getFullYear())}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
};

const markMessage = (book: string, { id, colour, ...rest }: Mark): MarkMessage =>
  create(MarkSchema, { ...rest, name: `books/${book}/marks/${id}`, color: COLOURS[colour] });

const isRead = (entry: Entry): entry is Read => entry.kind === 'read';

/** What was read, closed, in as many parts as RecordReading calls are needed. */
function parts(read: Read): Read[] {
  const seconds = Math.round(read.seconds);
  const count = Math.max(1, Math.ceil(read.spans.length / STRETCHES), Math.ceil(seconds / SECONDS));
  return Array.from({ length: count }, (_, k) => ({
    ...read,
    id: k === 0 ? read.id : crypto.randomUUID(),
    spans: read.spans.slice(k * STRETCHES, (k + 1) * STRETCHES),
    seconds: Math.min(SECONDS, Math.max(0, seconds - k * SECONDS)),
    closed: true,
  }));
}

async function sendRead({ id, book, day, place, spans, seconds }: Read): Promise<readonly PlaceMessage[]> {
  const { at, ...rest } = place;
  const answer = await api.recordReading({
    name: `books/${book}/reading`,
    place: create(PlaceSchema, rest),
    stretches: spans.map(([startLetter, endLetter]) => ({ startLetter, endLetter })),
    readSeconds: seconds,
    ageSeconds: Math.min(YEAR, Math.max(0, Math.round((Date.now() - at) / 1000))),
    day,
    requestId: id,
  });
  return answer.places;
}

async function sendMark({ book, mark, gone }: Change): Promise<void> {
  if (gone) await api.deleteMark({ name: `books/${book}/marks/${mark.id}`, allowMissing: true });
  else await api.updateMark({ mark: markMessage(book, mark), allowMissing: true });
}

/** The refusals that stay however often the same is sent. After any other failure it waits for a better time. */
const FINAL: readonly string[] = ['NOT_FOUND', 'BAD_REQUEST', 'TOO_MANY_MARKS'];
const refusedForGood = (error: unknown): boolean => error instanceof ApiError && FINAL.includes(error.reason);

export class Outbox {
  /** The list, while the browser keeps nothing for this page. */
  private held: readonly Entry[] | null = null;
  private sending = false;
  private failures = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** Told the places the server answers, and why it refused a change for good. */
  onPlaces: (book: string, places: readonly PlaceMessage[]) => void = () => undefined;
  onRefused: (error: unknown) => void = () => undefined;

  /** What waits, the oldest first. */
  private get entries(): readonly Entry[] {
    return this.held ?? kept<Entry[]>('outbox') ?? [];
  }

  private set entries(entries: readonly Entry[]) {
    this.held = keep('outbox', entries.length === 0 ? null : entries) ? null : entries;
  }

  constructor() {
    // A page of an earlier version wrote its entries without an ID.
    const { entries } = this;
    if (entries.some(({ id }) => (id as string | undefined) === undefined))
      this.entries = entries.map((each) => ({ ...each, id: (each.id as string | undefined) ?? crypto.randomUUID() }));
  }

  private soon(wait: number): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.flush(), wait);
  }

  /** The place this device turned to that the server may not know yet. */
  place(book: string): Place | null {
    const places = this.entries.filter(isRead).filter((each) => each.book === book);
    return places.reduce<Place | null>(
      (last, { place }) => (last === null || place.at >= last.at ? place : last),
      null,
    );
  }

  /** The changes of a book's marks that the server may not have yet, by the mark's id. */
  marks(book: string): Map<string, Mark | null> {
    const changes = this.entries.filter((each): each is Change => !isRead(each) && each.book === book);
    return new Map(changes.map(({ mark, gone }) => [mark.id, gone ? null : mark]));
  }

  read(book: string, place: Place, spans: readonly Span[], seconds: number): void {
    const day = dayOf(place.at);
    const { entries } = this;
    const open = entries.filter(isRead).find((each) => each.book === book && each.day === day && each.closed !== true);
    const next: Read = {
      kind: 'read',
      id: open?.id ?? crypto.randomUUID(),
      book,
      day,
      place: open !== undefined && open.place.at > place.at ? open.place : place,
      spans: mergeSpans([...(open?.spans ?? []), ...spans], SLACK),
      seconds: (open?.seconds ?? 0) + seconds,
    };
    this.entries = open === undefined ? [...entries, next] : entries.map((each) => (each === open ? next : each));
    // The last page leaves with the reader: the timers of a page that nobody sees may stand still.
    if (document.visibilityState === 'hidden') void this.flush();
    else this.soon(READ_WAIT);
  }

  change(book: string, mark: Mark, gone: boolean): void {
    const others = this.entries.filter((each) => isRead(each) || each.book !== book || each.mark.id !== mark.id);
    this.entries = [...others, { kind: 'mark', id: crypto.randomUUID(), book, mark, gone }];
    this.soon(MARK_WAIT);
  }

  /** The next one to send that was not tried in this round; what was read is closed for it. */
  private next(tried: ReadonlySet<string>): Entry | null {
    const { entries } = this;
    const entry = entries.find(({ id }) => !tried.has(id));
    if (entry === undefined) return null;
    if (!isRead(entry) || entry.closed === true) return entry;
    const closed = parts(entry);
    this.entries = entries.flatMap((each) => (each === entry ? closed : [each]));
    return closed[0] ?? null;
  }

  /** Sends one, and says whether it is done with: taken, refused for good, or kept for the next time. */
  private async send(entry: Entry): Promise<'done' | 'later' | 'stop'> {
    try {
      if (isRead(entry)) this.onPlaces(entry.book, await sendRead(entry));
      else await sendMark(entry);
    } catch (error) {
      // The service that failed at this one may still take the others.
      if (!refusedForGood(error)) return unreachable(error) ? 'stop' : 'later';
      this.onRefused(error);
    }
    this.entries = this.entries.filter(({ id }) => id !== entry.id);
    return 'done';
  }

  /** Sends what waits. What fails stays for the next time; without a network or a login all the rest does too. */
  async flush(): Promise<void> {
    clearTimeout(this.timer);
    if (this.sending) return;
    this.sending = true;
    const tried = new Set<string>();
    let failed = false;
    try {
      for (let entry = this.next(tried); entry !== null; entry = this.next(tried)) {
        tried.add(entry.id);
        const result = await this.send(entry);
        failed ||= result !== 'done';
        if (result === 'stop') break;
      }
    } finally {
      this.sending = false;
    }
    this.failures = failed ? this.failures + 1 : 0;
    if (failed) this.soon(Math.min(RETRY_LONGEST, RETRY_WAIT * 2 ** (this.failures - 1)));
  }
}
