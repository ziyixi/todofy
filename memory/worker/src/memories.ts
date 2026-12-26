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
import {
  checkTargetsExist,
  holds,
  MEMORY_ID,
  mergeRelatedLists,
  normalizeRelated,
  repointedList,
  stripMemoryPrefix,
} from './links.ts';
import { memoryError } from './reasons.ts';
import { looksSecret } from './secret.ts';
import type { MemoryRow, Store } from './store.ts';
import { closeTo, type Worded } from './words.ts';

export { holds } from './links.ts';

export interface Saved {
  readonly outcome: Outcome;
  readonly row?: MemoryRow;
  readonly similar?: readonly MemoryRow[];
}

/** The part of a row that a save and a rollback set. */
export type Content = Pick<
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
  | 'related'
  | 'merged_into'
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
  'related',
  'merged_into',
] as const satisfies readonly (keyof Content)[];
const CLEARABLE = new Set(['cues', 'mutes', 'related']);

export const listOf = (json: string): string[] => JSON.parse(json) as string[];

export const worded = (row: MemoryRow): Worded & { readonly row: MemoryRow } => ({
  id: row.id,
  summary: row.summary,
  topic: row.topic,
  detail: row.detail,
  cues: listOf(row.cues),
  row,
});

function bad(message: string): never {
  throw memoryError('BAD_REQUEST', message);
}

function memoryId(id: string): string {
  if (!MEMORY_ID.test(id)) bad('memory_id is 1 to 60 of a-z, 0-9 and -, and starts with a letter');
  return id;
}

/** A given list, tidied; the one before when none is given and it is not to be emptied. */
function listed(name: 'cues' | 'mutes', given: SaveMemoryRequest, before: string): string {
  if (given[name].length > 0)
    return JSON.stringify([...new Set(given[name].map((item) => item.trim()))].filter(Boolean));
  return given.clearedLists.includes(name) ? '[]' : before;
}

function relatedOf(given: SaveMemoryRequest, before: string, selfId: string): string {
  if (given.related.length > 0) return JSON.stringify(normalizeRelated(given.related, selfId));
  return given.clearedLists.includes('related') ? '[]' : before;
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
  related: '[]',
  merged_into: '',
};

/** What a save makes of the memory: what it gives, else what was. */
function content(
  given: SaveMemoryRequest,
  before: Content,
  today: string,
  selfId: string,
  mergedInto: string,
): Content {
  const summary = line(given.summary ?? before.summary);
  // Another text was said on another day and in other words than the one before.
  const said = summary === before.summary ? before : { quote: '', first_day: today };
  const retired = given.retired === undefined ? before.retired : Number(given.retired);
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
    retired,
    related: mergedInto !== '' ? JSON.stringify([mergedInto]) : relatedOf(given, before.related, selfId),
    merged_into: retired === 0 ? '' : mergedInto || before.merged_into,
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

/** Writes the next revision of a memory; whoever writes it says by that that it holds, but for `confirmedAt` (amend). */
export function revise(
  { store, writer, now }: Writing,
  id: string,
  next: Content,
  before: MemoryRow | undefined,
  confirmedAt = now,
): MemoryRow {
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
    confirmed_at: confirmedAt,
  };
  store.put(row);
  return row;
}

/** Writes the next revision of a memory that nobody said still holds: by tidying it, or by a change of one it links to. */
export const amend = (
  writing: Writing,
  before: MemoryRow,
  next: Content,
  confirmedAt = before.confirmed_at,
): MemoryRow => revise(writing, before.id, next, before, confirmedAt);

function changed(next: Content, before: MemoryRow): boolean {
  return next.retired !== before.retired || CONTENT_KEYS.some((key) => next[key] !== before[key]);
}

function validateMergeTarget(
  raw: string,
  selfId: string,
  retired: boolean | undefined,
  rows: readonly MemoryRow[],
  today: string,
): MemoryRow | undefined {
  if (raw === '') return undefined;
  if (retired !== true) bad('merged_into requires retired=true');
  const targetId = stripMemoryPrefix(raw);
  if (!MEMORY_ID.test(targetId) || targetId === selfId) bad('merged_into must name another memory');
  const target = rows.find((row) => row.id === targetId);
  if (target === undefined) throw memoryError('LINK_TARGET_NOT_FOUND');
  if (!holds(target, today)) bad('merged_into target must be active');
  return target;
}

function applyMergeRedirect(writing: Writing, before: MemoryRow, target: MemoryRow, absorbed: readonly string[]): void {
  const { store } = writing;
  const absorbedJson = JSON.stringify(absorbed);
  if (absorbedJson !== target.related) {
    amend(writing, target, { ...contentOf(target), related: absorbedJson });
  }
  const referrers = new Set(store.referencedBy(before.id));
  for (const row of store.memories()) if (row.merged_into === before.id) referrers.add(row.id);
  for (const sourceId of [...referrers].sort()) {
    if (sourceId === before.id || sourceId === target.id) continue;
    const source = store.memory(sourceId);
    if (source === undefined) continue;
    const nextLinks = JSON.stringify(repointedList(listOf(source.related), sourceId, before.id, target.id));
    const nextMergedInto = source.merged_into === before.id ? target.id : source.merged_into;
    if (nextLinks !== source.related || nextMergedInto !== source.merged_into) {
      amend(writing, source, { ...contentOf(source), related: nextLinks, merged_into: nextMergedInto });
    }
  }
}

function checkBefore(before: MemoryRow | undefined, request: SaveMemoryRequest): void {
  if (before !== undefined) {
    checkEtag(request.etag, before);
    return;
  }
  if (request.retired !== undefined || request.etag !== '' || request.mergedInto !== '')
    throw memoryError('NOT_FOUND', 'no memory has this name; the list shows the names');
}

function similarRows(rows: readonly MemoryRow[], next: Content, today: string): MemoryRow[] {
  const holding = rows.filter((row) => holds(row, today)).map(worded);
  return closeTo(holding, { summary: next.summary, cues: listOf(next.cues) }).map(({ row }) => row);
}

export function saveMemory(writing: Writing, request: SaveMemoryRequest): Saved {
  const { store, now } = writing;
  const id = memoryId(stripMemoryPrefix(request.memoryId));
  if (request.clearedLists.some((name) => !CLEARABLE.has(name))) bad('cleared_lists: cues, mutes or related');
  const today = ownerDay(now);
  const rows = store.memories();
  const before = rows.find((row) => row.id === id);
  checkBefore(before, request);
  const target = validateMergeTarget(request.mergedInto, id, request.retired, rows, today);
  const next = content(request, before ?? NEW, today, id, target?.id ?? '');
  checkContent(next);
  checkTargetsExist(listOf(next.related), new Set(rows.map((row) => row.id)));
  const absorbed =
    target !== undefined && before !== undefined
      ? mergeRelatedLists(listOf(target.related), listOf(before.related), new Set([id, target.id]))
      : null;
  if (before !== undefined && !changed(next, before)) {
    return { outcome: Outcome.CONFIRMED, row: { ...before, confirmed_at: store.confirm(before, now) } };
  }
  checkRoom(rows, before === undefined, next.topic);
  if (before === undefined && !request.separate) {
    const similar = similarRows(rows, next, today);
    if (similar.length > 0) return { outcome: Outcome.NOT_SAVED_SIMILAR, similar };
  }
  const row = revise(writing, id, next, before);
  if (target !== undefined && before !== undefined && absorbed !== null) {
    applyMergeRedirect(writing, before, target, absorbed);
  }
  return { outcome: before === undefined ? Outcome.ADDED : Outcome.CHANGED, row };
}

/** The memory a resource name names. */
export function named(store: Store, name: string): MemoryRow {
  const row = store.memory(stripMemoryPrefix(name));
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
  const existing = new Set(writing.store.memories().map((row) => row.id));
  const safeRelated = listOf(from.related).filter((target) => target !== before.id && existing.has(target));
  const next: Content = {
    ...pick(from),
    related: JSON.stringify(safeRelated),
    merged_into: '',
    retired: 0,
  };
  return changed(next, before) ? revise(writing, before.id, next, before) : before;
}

export const contentOf = (row: MemoryRow): Content => ({ ...pick(row), retired: row.retired });

const pick = (row: MemoryRow): Omit<Content, 'retired'> =>
  Object.fromEntries(CONTENT_KEYS.map((key) => [key, row[key]])) as Omit<Content, 'retired'>;

export function deleteMemory(writing: Writing, request: { readonly name: string; readonly etag: string }): void {
  const { store } = writing;
  const row = named(store, request.name);
  checkEtag(request.etag, row);
  const referrers = new Set(store.referencedBy(row.id));
  for (const other of store.memories()) if (other.merged_into === row.id) referrers.add(other.id);
  for (const sourceId of [...referrers].sort()) {
    if (sourceId === row.id) continue;
    const source = store.memory(sourceId);
    if (source === undefined) continue;
    const nextLinks = JSON.stringify(listOf(source.related).filter((target) => target !== row.id));
    const nextMergedInto = source.merged_into === row.id ? '' : source.merged_into;
    if (nextLinks !== source.related || nextMergedInto !== source.merged_into) {
      amend(writing, source, { ...contentOf(source), related: nextLinks, merged_into: nextMergedInto });
    }
  }
  store.remove(row.id, JSON.stringify({ ...NEW, retired: 1 }));
}
