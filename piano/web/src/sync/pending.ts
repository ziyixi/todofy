/**
 * What the server has not heard yet of one piece, as names of what changed and never as copies of it: sending always
 * takes the piece as it is then, so a day without a network is one request, and an interrupted one is just repeated.
 */
import type { Passage, Piece } from '../piece.ts';

/** The fields a change of which is sent by itself; `place` goes with the time the piece was open. */
export const FIELDS = ['title', 'composer', 'bpm', 'beats', 'repeats', 'first', 'place'] as const;
export type Field = (typeof FIELDS)[number];

export interface Pending {
  readonly id: string;
  /** The server has not got the piece, or not all of its files. */
  readonly create: boolean;
  /** To the bin, or out of it. */
  readonly bin: 'in' | 'out' | null;
  readonly fields: readonly Field[];
  readonly passages: readonly string[];
  readonly passagesGone: readonly string[];
  readonly strokes: readonly string[];
  readonly strokesGone: readonly string[];
  /** The days of this device's count that grew. */
  readonly days: readonly string[];
}

export const nothingPending = (id: string): Pending => ({
  id,
  create: false,
  bin: null,
  fields: [],
  passages: [],
  passagesGone: [],
  strokes: [],
  strokesGone: [],
  days: [],
});

export const hasNotes = (pending: Pending): boolean =>
  pending.passages.length +
    pending.passagesGone.length +
    pending.strokes.length +
    pending.strokesGone.length +
    pending.days.length >
  0;

export const isPending = (pending: Pending): boolean =>
  pending.create || pending.bin !== null || pending.fields.length > 0 || hasNotes(pending);

const without = (list: readonly string[], gone: ReadonlySet<string>): string[] => list.filter((id) => !gone.has(id));

/** Names that came or changed join `now` and leave `gone`; those that went do the reverse. */
function moved(
  now: readonly string[],
  gone: readonly string[],
  came: readonly string[],
  went: readonly string[],
): [string[], string[]] {
  const [coming, going] = [new Set(came), new Set(went)];
  return [
    [...without(now, new Set([...going, ...coming])), ...came],
    [...without(gone, new Set([...coming, ...going])), ...went],
  ];
}

interface Named {
  readonly id: string;
}

function difference(before: readonly Named[], after: readonly Named[]): [came: string[], went: string[]] {
  if (before === after) return [[], []];
  const old = new Map(before.map((one) => [one.id, one]));
  const came = after.filter((one) => old.get(one.id) !== one).map(({ id }) => id);
  const still = new Set(after.map(({ id }) => id));
  return [came, before.filter(({ id }) => !still.has(id)).map(({ id }) => id)];
}

const same = (field: Field, one: Piece, other: Piece): boolean =>
  one[field] === other[field] && (field !== 'place' || one.opened === other.opened);

/** What is still to be sent after the owner changed a piece from `before` to `after`. */
export function changed(pending: Pending, before: Piece, after: Piece): Pending {
  const fields = FIELDS.filter((field) => pending.fields.includes(field) || !same(field, before, after));
  const [passages, passagesGone] = moved(
    pending.passages,
    pending.passagesGone,
    ...difference(before.passages, after.passages),
  );
  const [strokes, strokesGone] = moved(
    pending.strokes,
    pending.strokesGone,
    ...difference(before.strokes, after.strokes),
  );
  const grown = Object.keys(after.mine.days).filter((day) => after.mine.days[day] !== before.mine.days[day]);
  const days = [...new Set([...pending.days, ...grown])];
  return { ...pending, fields, passages, passagesGone, strokes, strokesGone, days };
}

const passageOf = (piece: Piece, id: string): Passage | undefined => piece.passages.find((one) => one.id === id);

/** What is still to be sent after `sent` arrived as the piece was `then`: what changed on the way stays. */
export function settled(pending: Pending, now: Piece, sent: Pending, then: Piece): Pending {
  const had = (list: readonly string[], id: string): boolean => list.includes(id);
  return {
    ...pending,
    create: pending.create && !sent.create,
    bin: pending.bin === sent.bin ? null : pending.bin,
    fields: pending.fields.filter((field) => !sent.fields.includes(field) || !same(field, now, then)),
    passages: pending.passages.filter((id) => !had(sent.passages, id) || passageOf(now, id) !== passageOf(then, id)),
    passagesGone: pending.passagesGone.filter((id) => !had(sent.passagesGone, id)),
    strokes: pending.strokes.filter((id) => !had(sent.strokes, id)),
    strokesGone: pending.strokesGone.filter((id) => !had(sent.strokesGone, id)),
    days: pending.days.filter((day) => !had(sent.days, day) || now.mine.days[day] !== then.mine.days[day]),
  };
}

/**
 * What a server lost of a piece: all of it, or, when it came back from an older backup, what was written on it since and
 * perhaps also its fields.
 */
export type Lost = 'piece' | 'fields' | 'notes';

/** What is to be sent of a piece so that the server has again what this device has. What was taken away stays so. */
export const owed = (pending: Pending, piece: Piece, lost: Lost): Pending => ({
  ...pending,
  create: pending.create || lost === 'piece',
  bin: lost === 'fields' ? (pending.bin ?? (piece.gone === null ? 'out' : 'in')) : pending.bin,
  // The place always goes: there the later open_time counts, whoever sends it.
  fields: FIELDS.filter(
    (field) => lost !== 'notes' || (field === 'place' && piece.place !== null) || pending.fields.includes(field),
  ),
  passages: piece.passages.map(({ id }) => id),
  strokes: piece.strokes.map(({ id }) => id),
  days: Object.keys(piece.mine.days),
});
