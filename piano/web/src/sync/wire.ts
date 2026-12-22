/** The piece of this device and the messages of `piano.ui.v1`, each made from the other. */
import {
  NotesSchema,
  PassageSchema,
  PracticeCountSchema,
  PracticeDaySchema,
  Stroke_Color,
  StrokeSchema,
  type Notes,
  type Passage as WirePassage,
  type PracticeCount,
  type Stroke as WireStroke,
} from '@ziyixi/proto/piano/ui/v1/notes_pb';
import {
  Piece_Kind,
  PieceSchema,
  SpotSchema,
  type Piece as WirePiece,
  type Spot as WireSpot,
} from '@ziyixi/proto/piano/ui/v1/score_pb';
import { create } from '@ziyixi/proto/protobuf';
import { timestampFromMs, timestampMs, type Timestamp } from '@ziyixi/proto/protobuf-wkt';
import {
  blankPiece,
  together,
  type Colour,
  type Count,
  type Passage,
  type Piece,
  type Spot,
  type Stroke,
} from '../piece.ts';
import type { Field, Pending } from './pending.ts';

const COLOURS: Readonly<Record<Colour, Stroke_Color>> = {
  red: Stroke_Color.RED,
  blue: Stroke_Color.BLUE,
  grey: Stroke_Color.GREY,
};
/** The names of the fields in `update_mask`. */
const NAMES: Readonly<Record<Field, readonly string[]>> = {
  title: ['title'],
  composer: ['composer'],
  bpm: ['beats_per_minute'],
  beats: ['beats_per_bar'],
  repeats: ['skip_repeats'],
  first: ['bar_number_offset'],
  place: ['place', 'open_time'],
};

export const nameOf = (id: string): string => `pieces/${id}`;
export const notesOf = (id: string): string => `pieces/${id}/notes`;
export const idOf = ({ name }: { readonly name: string }): string => name.slice('pieces/'.length);
export const maskOf = (fields: readonly Field[]): string[] => fields.flatMap((field) => NAMES[field]);

const ms = (time: Timestamp | undefined): number => (time === undefined ? 0 : timestampMs(time));
const spotIn = (spot: WireSpot | undefined): Spot => ({ page: spot?.page ?? 1, x: spot?.x ?? 0, y: spot?.y ?? 0 });

export function pieceOut(piece: Piece): WirePiece {
  return create(PieceSchema, {
    name: nameOf(piece.id),
    title: piece.title,
    composer: piece.composer,
    kind: piece.kind === 'pdf' ? Piece_Kind.PDF : Piece_Kind.PICTURES,
    fileSizes: [...piece.sizes],
    beatsPerMinute: piece.bpm,
    beatsPerBar: piece.beats,
    skipRepeats: !piece.repeats,
    barNumberOffset: piece.first - 1,
    ...(piece.place === null ? {} : { place: create(SpotSchema, piece.place) }),
    openTime: timestampFromMs(piece.opened),
  });
}

/** When one of a piece's fields last changed there. */
export const heardIn = ({ updateTime }: WirePiece): number => ms(updateTime);
const goneIn = ({ deleteTime, purgeTime }: WirePiece): number | null =>
  deleteTime === undefined ? null : ms(purgeTime);

/** The fields the server keeps, as it answers them. */
function fieldsIn(wire: WirePiece): Pick<Piece, Field | 'opened'> {
  return {
    title: wire.title,
    composer: wire.composer,
    bpm: wire.beatsPerMinute || 60,
    beats: wire.beatsPerBar || 4,
    repeats: !wire.skipRepeats,
    first: wire.barNumberOffset + 1,
    place: wire.place === undefined ? null : spotIn(wire.place),
    opened: ms(wire.openTime) || ms(wire.createTime),
  };
}

/** A piece another device added, before its files and its notes are here. */
export function pieceIn(wire: WirePiece): Piece {
  return {
    ...blankPiece,
    ...fieldsIn(wire),
    id: idOf(wire),
    kind: wire.kind === Piece_Kind.PICTURES ? 'pictures' : 'pdf',
    sizes: [...wire.fileSizes],
    added: ms(wire.createTime),
    heard: heardIn(wire),
    gone: goneIn(wire),
  };
}

/** `piece` with `change`, or itself when that changes nothing: then nothing is drawn or kept again. */
function withChange(piece: Piece, change: Partial<Piece>): Piece {
  const keys = Object.keys(change) as (keyof Piece)[];
  return keys.every((key) => piece[key] === change[key]) ? piece : { ...piece, ...change };
}

const sameSpot = (one: Spot | null, other: Spot | null): boolean =>
  one === other ||
  (one !== null && other !== null && one.page === other.page && one.x === other.x && one.y === other.y);

/** The piece with what the server says of its fields, except those the owner changed here since. */
export function mergeFields(piece: Piece, wire: WirePiece, pending: Pending): Piece {
  const theirs = fieldsIn(wire);
  const keeps = (field: Field): boolean => pending.fields.includes(field);
  // A piece that is open here is further than what the server last heard.
  const older = keeps('place') || theirs.opened <= piece.opened;
  const place = older || sameSpot(piece.place, theirs.place) ? piece.place : theirs.place;
  return withChange(piece, {
    heard: heardIn(wire),
    title: keeps('title') ? piece.title : theirs.title,
    composer: keeps('composer') ? piece.composer : theirs.composer,
    bpm: keeps('bpm') ? piece.bpm : theirs.bpm,
    beats: keeps('beats') ? piece.beats : theirs.beats,
    repeats: keeps('repeats') ? piece.repeats : theirs.repeats,
    first: keeps('first') ? piece.first : theirs.first,
    place,
    opened: Math.max(piece.opened, theirs.opened),
    gone: pending.bin === null ? goneIn(wire) : piece.gone,
  });
}

const passageOut = ({ id, from, to, bpm, rounds, at }: Passage): WirePassage =>
  create(PassageSchema, {
    passageId: id,
    startSpot: create(SpotSchema, from),
    endSpot: create(SpotSchema, to),
    beatsPerMinute: bpm,
    roundCount: rounds,
    practiceTime: timestampFromMs(at),
  });

const passageIn = (wire: WirePassage): Passage => ({
  id: wire.passageId,
  from: spotIn(wire.startSpot),
  to: spotIn(wire.endSpot),
  bpm: wire.beatsPerMinute,
  rounds: wire.roundCount,
  at: ms(wire.practiceTime),
});

const strokeOut = (stroke: Stroke): WireStroke =>
  create(StrokeSchema, {
    strokeId: stroke.id,
    page: stroke.page,
    color: COLOURS[stroke.colour],
    width: stroke.width,
    coordinates: [...stroke.points],
    systemY: stroke.system,
  });

const strokeIn = (wire: WireStroke): Stroke => ({
  id: wire.strokeId,
  page: wire.page,
  system: wire.systemY,
  colour: wire.color === Stroke_Color.BLUE ? 'blue' : wire.color === Stroke_Color.GREY ? 'grey' : 'red',
  width: wire.width,
  points: [...wire.coordinates],
});

const countIn = ({ days, barSeconds }: PracticeCount): Count => ({
  bars: [...barSeconds],
  days: Object.fromEntries(days.map(({ day, practiceSeconds }) => [day, practiceSeconds])),
});

/** The larger of each number: a device's own count never goes back. */
function larger(one: Count, other: Count): Count {
  const days: Record<string, number> = { ...one.days };
  for (const [day, seconds] of Object.entries(other.days)) days[day] = Math.max(days[day] ?? 0, seconds);
  const length = Math.max(one.bars.length, other.bars.length);
  return { bars: Array.from({ length }, (_, k) => Math.max(one.bars[k] ?? 0, other.bars[k] ?? 0)), days };
}

/**
 * A passage both know, by the server's own rule: whoever practised it last says where it is and how fast it goes, and
 * the larger count of rounds stays.
 */
function laterOf(theirs: Passage, ours: Passage | undefined, fresh: boolean): Passage {
  if (ours === undefined) return theirs;
  const later = ours.at > theirs.at || (fresh && ours.at === theirs.at) ? ours : theirs;
  const rounds = Math.max(ours.rounds, theirs.rounds);
  return later.rounds === rounds ? later : { ...later, rounds };
}

/** The piece with the notes the server holds; what the owner did here and it has not heard yet stays as it is here. */
export function mergeNotes(piece: Piece, notes: Notes, pending: Pending, device: string): Piece {
  const mix = <T extends { readonly id: string }>(
    theirs: readonly T[],
    ours: readonly T[],
    fresh: readonly string[],
    gone: readonly string[],
  ): T[] => {
    const [kept, away] = [new Set(fresh), new Set(gone)];
    return [...theirs.filter(({ id }) => !kept.has(id) && !away.has(id)), ...ours.filter(({ id }) => kept.has(id))];
  };
  const ours = new Map(piece.passages.map((passage) => [passage.id, passage]));
  const passages = notes.passages.map(passageIn);
  const both = new Set(passages.map(({ id }) => id));
  const counts = notes.practiceCounts;
  const own = counts.find((count) => count.device === device);
  return {
    ...piece,
    passages: mix(
      passages.map((theirs) => laterOf(theirs, ours.get(theirs.id), pending.passages.includes(theirs.id))),
      piece.passages,
      pending.passages.filter((id) => !both.has(id)),
      pending.passagesGone,
    ),
    strokes: mix(notes.strokes.map(strokeIn), piece.strokes, pending.strokes, pending.strokesGone),
    mine: own === undefined ? piece.mine : larger(piece.mine, countIn(own)),
    others: counts
      .filter((count) => count !== own)
      .map(countIn)
      .reduce(together, { bars: [], days: {} }),
    revision: notes.revision,
  };
}

/** One ChangeNotes request, and the names of what it carries. */
export interface NotesChange {
  readonly passages: WirePassage[];
  readonly removedPassageIds: string[];
  readonly strokes: WireStroke[];
  readonly removedStrokeIds: string[];
  readonly practiceCount?: PracticeCount;
  readonly sent: Pick<Pending, 'passages' | 'passagesGone' | 'strokes' | 'strokesGone' | 'days'>;
}

/** What one request may hold: the server takes 1 MiB, 500 lines, 5000 names and 20,000 bars. */
const LIMITS = { numbers: 60_000, strokes: 400, names: 4000, bars: 20_000 };

function strokeBatches(strokes: readonly Stroke[]): Stroke[][] {
  const batches: Stroke[][] = [];
  let numbers = 0;
  for (const stroke of strokes) {
    const last = batches.at(-1);
    if (last === undefined || last.length >= LIMITS.strokes || numbers + stroke.points.length > LIMITS.numbers) {
      batches.push([stroke]);
      numbers = stroke.points.length;
    } else {
      last.push(stroke);
      numbers += stroke.points.length;
    }
  }
  return batches;
}

function countOut(piece: Piece, days: readonly string[], device: string): PracticeCount {
  return create(PracticeCountSchema, {
    device,
    days: [...days]
      .sort()
      .map((day) => create(PracticeDaySchema, { day, practiceSeconds: Math.min(86_400, piece.mine.days[day] ?? 0) })),
    barSeconds: piece.mine.bars.slice(0, LIMITS.bars).map((seconds) => Math.round(seconds)),
  });
}

/** What the server has not heard of a piece's notes, in requests it takes. */
export function notesOut(piece: Piece, pending: Pending, device: string): NotesChange[] {
  const passages = piece.passages.filter(({ id }) => pending.passages.includes(id)).slice(0, 200);
  const fresh = new Set(pending.strokes);
  const [strokes = [], ...more] = strokeBatches(piece.strokes.filter(({ id }) => fresh.has(id)));
  const strokesGone = pending.strokesGone.slice(0, LIMITS.names);
  const passagesGone = pending.passagesGone.slice(0, 200);
  const later = (batch: readonly Stroke[]): NotesChange => ({
    passages: [],
    removedPassageIds: [],
    strokes: batch.map(strokeOut),
    removedStrokeIds: [],
    sent: { passages: [], passagesGone: [], strokes: batch.map(({ id }) => id), strokesGone: [], days: [] },
  });
  const first: NotesChange = {
    ...later(strokes),
    passages: passages.map(passageOut),
    removedPassageIds: passagesGone,
    removedStrokeIds: strokesGone,
    ...(pending.days.length === 0 ? {} : { practiceCount: countOut(piece, pending.days, device) }),
    sent: {
      passages: passages.map(({ id }) => id),
      passagesGone,
      strokes: strokes.map(({ id }) => id),
      strokesGone,
      days: pending.days,
    },
  };
  return [first, ...more.map(later)];
}

/**
 * The same with each kind of thing in a request of its own, for a piece that is full: what is one too many then keeps
 * nothing else from going. What was taken away goes first and makes room.
 */
export function apart({ sent, ...change }: NotesChange): NotesChange[] {
  const none = { passages: [], removedPassageIds: [], strokes: [], removedStrokeIds: [] };
  const nothing = { passages: [], passagesGone: [], strokes: [], strokesGone: [], days: [] };
  const { passagesGone, strokesGone } = sent;
  const { passages, strokes, practiceCount, removedPassageIds, removedStrokeIds } = change;
  const all: NotesChange[] = [
    { ...none, removedPassageIds, removedStrokeIds, sent: { ...nothing, passagesGone, strokesGone } },
    { ...none, passages, sent: { ...nothing, passages: sent.passages } },
    { ...none, strokes, sent: { ...nothing, strokes: sent.strokes } },
    { ...none, ...(practiceCount && { practiceCount }), sent: { ...nothing, days: sent.days } },
  ];
  return all.filter(carries);
}

/** Whether a request has anything in it. */
export const carries = ({ sent }: NotesChange): boolean => Object.values(sent).some((names) => names.length > 0);

/** For tests and an empty answer. */
export const noNotes = (id: string): Notes => create(NotesSchema, { name: notesOf(id) });
