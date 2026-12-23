/**
 * What a save, a rollback and a deletion do to a memory (../../docs/design.md "Writing"). A save names one memory and
 * gives only what it changes; the program says what that did, keeps the state before it as a revision, and holds back a
 * new memory that is close to one that exists, so that one thing is not kept twice. Runs inside the caller's
 * transaction; a refusal names the rule and never repeats the text.
 */
import type { SaveMemoryRequest } from '@ziyixi/proto/memory/ui/v1/memory_ui_service_pb';
import { SaveMemoryResponse_Outcome as Outcome } from '@ziyixi/proto/memory/ui/v1/memory_ui_service_pb';
import { Memory_Change as Change, Memory_Kind as Kind } from '@ziyixi/proto/memory/ui/v1/memory_pb';
import { isDay, ownerDay } from './days.ts';
import {
  CUE_MAX,
  CUES_MAX,
  DETAIL_MAX,
  MEMORIES_MAX,
  MUTE_MAX,
  MUTES_MAX,
  QUOTE_MAX,
  SUMMARY_MAX,
  TOPIC_MAX,
  TOPICS_MAX,
} from './limits.ts';
import { memoryError } from './reasons.ts';
import { looksSecret } from './secret.ts';
import type { MemoryRow, Store } from './store.ts';
import { closeTo, type Worded } from './words.ts';

const ID = /^[a-z][a-z0-9-]{0,59}$/;

export interface Saved {
  readonly outcome: Outcome;
  readonly row?: MemoryRow;
  readonly similar?: readonly MemoryRow[];
}

/** The part of a row that a save and a rollback set. */
type Content = Pick<
  MemoryRow,
  | 'summary'
  | 'topic'
  | 'kind'
  | 'detail'
  | 'cues'
  | 'quote'
  | 'first_day'
  | 'last_day'
  | 'newsletter'
  | 'mutes'
  | 'retired'
>;
const CONTENT_KEYS = [
  'summary',
  'topic',
  'kind',
  'detail',
  'cues',
  'quote',
  'first_day',
  'last_day',
  'newsletter',
  'mutes',
] as const satisfies readonly (keyof Content)[];

export const listOf = (json: string): string[] => JSON.parse(json) as string[];

export const worded = (row: MemoryRow): Worded & { readonly row: MemoryRow } => ({
  id: row.id,
  summary: row.summary,
  topic: row.topic,
  detail: row.detail,
  cues: listOf(row.cues),
  row,
});

/** Whether readers are handed it on the owner's day `today`. */
export const holds = (row: MemoryRow, today: string): boolean =>
  row.retired === 0 && (row.last_day === '' || row.last_day >= today);

function bad(message: string): never {
  throw memoryError('BAD_REQUEST', message);
}

function memoryId(id: string): string {
  if (!ID.test(id)) bad('memory_id is 1 to 60 of a-z, 0-9 and -, and starts with a letter');
  return id;
}

/** A given list, tidied; the one before when none is given and it is not to be emptied. */
function listed(name: 'cues' | 'mutes', given: SaveMemoryRequest, before: string): string {
  if (given[name].length > 0)
    return JSON.stringify([...new Set(given[name].map((item) => item.trim()))].filter(Boolean));
  return given.clearedLists.includes(name) ? '[]' : before;
}

/** One line, whatever breaks the caller's text had. */
const line = (text: string): string => text.replace(/\s+/g, ' ').trim();

/** The memory before its first save. */
const NEW: Content = {
  summary: '',
  topic: '',
  kind: Kind.FACT,
  detail: '',
  cues: '[]',
  quote: '',
  first_day: '',
  last_day: '',
  newsletter: 0,
  mutes: '[]',
  retired: 0,
};

/** What a save makes of the memory: what it gives, else what was. */
function content(given: SaveMemoryRequest, before: Content, today: string): Content {
  const summary = line(given.summary ?? before.summary);
  // Another text was said on another day and in other words than the one before.
  const said = summary === before.summary ? before : { quote: '', first_day: today };
  return {
    summary,
    topic: line(given.topic ?? before.topic),
    kind: given.kind || before.kind,
    detail: (given.detail ?? before.detail).trim(),
    cues: listed('cues', given, before.cues),
    quote: (given.quote ?? said.quote).trim(),
    first_day: given.firstDay ?? said.first_day,
    last_day: given.lastDay ?? before.last_day,
    newsletter: Number(given.newsletter ?? before.newsletter),
    mutes: listed('mutes', given, before.mutes),
    retired: Number(given.retired === true),
  };
}

const longer = (text: string, most: number): boolean => Array.from(text).length > most;

function checkContent(next: Content): void {
  if (next.summary === '' || next.topic === '') bad('a memory needs its summary and its topic');
  if (longer(next.summary, SUMMARY_MAX)) bad(`summary is one line of at most ${String(SUMMARY_MAX)} characters`);
  if (longer(next.topic, TOPIC_MAX)) bad(`topic is at most ${String(TOPIC_MAX)} characters`);
  if (longer(next.detail, DETAIL_MAX)) bad(`detail is at most ${String(DETAIL_MAX)} characters`);
  if (longer(next.quote, QUOTE_MAX)) bad(`quote is at most ${String(QUOTE_MAX)} characters`);
  const [cues, mutes] = [listOf(next.cues), listOf(next.mutes)];
  if (cues.length > CUES_MAX || cues.some((cue) => longer(cue, CUE_MAX)))
    bad(`cues are at most ${String(CUES_MAX)} of at most ${String(CUE_MAX)} characters`);
  if (mutes.length > MUTES_MAX || mutes.some((mute) => longer(mute, MUTE_MAX) || !/^[\w.:-]+$/.test(mute)))
    bad(`mutes are at most ${String(MUTES_MAX)} prefixes of reminder keys`);
  if (!isDay(next.first_day)) bad('first_day is not a day (YYYY-MM-DD)');
  if (next.last_day !== '' && !isDay(next.last_day)) bad('last_day is not a day (YYYY-MM-DD)');
  if (next.last_day !== '' && next.last_day < next.first_day) bad('last_day is before first_day');
  if ([next.summary, next.topic, next.detail, next.quote, ...cues].some(looksSecret)) throw memoryError('LOOKS_SECRET');
}

function checkRoom(rows: readonly MemoryRow[], added: boolean, topic: string): void {
  if (added && rows.length >= MEMORIES_MAX) throw memoryError('MEMORIES_FULL');
  const topics = new Set(rows.map((row) => row.topic));
  if (!topics.has(topic) && topics.size >= TOPICS_MAX)
    throw memoryError('TOPICS_FULL', `there are ${String(TOPICS_MAX)} topics; use one of: ${[...topics].join(', ')}`);
}

function checkEtag(etag: string, row: MemoryRow): void {
  if (etag !== '' && etag !== etagOf(row)) throw memoryError('ETAG_MISMATCH');
}

export const etagOf = (row: MemoryRow): string => `r${String(row.revision)}`;

export interface Writing {
  readonly store: Store;
  /** Who writes: `owner`, or the assistant that called. */
  readonly writer: string;
  readonly now: number;
}

/** Writes the next revision of a memory. */
function revise({ store, writer, now }: Writing, id: string, next: Content, before: MemoryRow | undefined): MemoryRow {
  const change = (): Change => {
    if (before === undefined) return Change.ADDED;
    if (before.retired === next.retired) return Change.EDITED;
    return next.retired === 1 ? Change.RETIRED : Change.RESTORED;
  };
  const row: MemoryRow = {
    id,
    revision: (before?.revision ?? 0) + 1,
    ...next,
    change: change(),
    writer,
    created_at: before?.created_at ?? now,
    updated_at: now,
    confirmed_at: now,
  };
  store.put(row);
  return row;
}

function changed(next: Content, before: MemoryRow): boolean {
  return next.retired !== before.retired || CONTENT_KEYS.some((key) => next[key] !== before[key]);
}

export function saveMemory(writing: Writing, request: SaveMemoryRequest): Saved {
  const { store, now } = writing;
  const id = memoryId(request.memoryId.replace(/^memories\//, ''));
  if (request.clearedLists.some((name) => name !== 'cues' && name !== 'mutes')) bad('cleared_lists: cues or mutes');
  const today = ownerDay(now);
  const rows = store.memories();
  const before = rows.find((row) => row.id === id);
  if (before === undefined && (request.retired !== undefined || request.etag !== ''))
    throw memoryError('NOT_FOUND', 'no memory has this name; the list shows the names');
  if (before !== undefined) checkEtag(request.etag, before);
  const next = content(request, before ?? NEW, today);
  checkContent(next);
  if (before !== undefined && !changed(next, before)) {
    store.confirm(id, now);
    return { outcome: Outcome.CONFIRMED, row: { ...before, confirmed_at: now } };
  }
  checkRoom(rows, before === undefined, next.topic);
  if (before === undefined && !request.separate) {
    const holding = rows.filter((row) => holds(row, today)).map(worded);
    const similar = closeTo(holding, { summary: next.summary, cues: listOf(next.cues) });
    if (similar.length > 0) return { outcome: Outcome.NOT_SAVED_SIMILAR, similar: similar.map(({ row }) => row) };
  }
  const row = revise(writing, id, next, before);
  return { outcome: before === undefined ? Outcome.ADDED : Outcome.CHANGED, row };
}

/** The memory a resource name names. */
export function named(store: Store, name: string): MemoryRow {
  const row = store.memory(name.replace(/^memories\//, ''));
  if (row === undefined) throw memoryError('NOT_FOUND');
  return row;
}

/** Makes an earlier revision's content the memory's own again; it holds again then. */
export function rollbackMemory(
  writing: Writing,
  request: { readonly name: string; readonly revisionId: string; readonly etag: string },
): MemoryRow {
  const before = named(writing.store, request.name);
  checkEtag(request.etag, before);
  const from = /^\d{1,9}$/.test(request.revisionId)
    ? writing.store.revision(before.id, Number(request.revisionId))
    : undefined;
  if (from === undefined) throw memoryError('REVISION_NOT_FOUND');
  const next: Content = { ...pick(from), retired: 0 };
  return changed(next, before) ? revise(writing, before.id, next, before) : before;
}

const pick = (row: MemoryRow): Omit<Content, 'retired'> =>
  Object.fromEntries(CONTENT_KEYS.map((key) => [key, row[key]])) as Omit<Content, 'retired'>;

export function deleteMemory(store: Store, request: { readonly name: string; readonly etag: string }): void {
  const row = named(store, request.name);
  checkEtag(request.etag, row);
  store.remove(row.id);
}
