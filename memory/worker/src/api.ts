/**
 * The API (proto/memory/ui/v1) and the shared backup methods (proto/common/backup/v1): one handler per rpc, inside
 * MemoryState (state.ts), after the Worker's checks (index.ts). What a memory says never reaches a log.
 */
import type { StoreHost } from '@ziyixi/backup-kit/store';
import { storeBackupHandlers } from '@ziyixi/backup-kit/store-api';
import type { ServiceHandlers, ShapeOf } from '@ziyixi/proto/http-transcoder';
import {
  MemorySchema,
  type Memory,
  type Memory_Change as Change,
  type Memory_Kind as Kind,
} from '@ziyixi/proto/memory/ui/v1/memory_pb';
import {
  ListMemoriesResponseSchema,
  ListMemoryDreamsResponseSchema,
  ListMemoryRevisionsResponseSchema,
  QueryMemoryUseResponseSchema,
  RecallMemoriesResponseSchema,
  SaveMemoryResponseSchema,
  type MemoryUiService,
  type RecallMemoriesResponse,
} from '@ziyixi/proto/memory/ui/v1/memory_ui_service_pb';
import { encodePageToken } from '@ziyixi/proto/page-token';
import { create } from '@ziyixi/proto/protobuf';
import { EmptySchema, timestampFromMs } from '@ziyixi/proto/protobuf/wkt';
import type { OwnerCall } from '@ziyixi/worker-kit/owner-service';
import { cursorOf } from '@ziyixi/worker-kit/status';
import { callerOf, SCHEDULE } from './caller.ts';
import { addDays, isDay, ownerDay, weekOf } from './days.ts';
import { applyMemoryDream } from './dream.ts';
import { canonicalRequestHash, dreamMessage, UUID4 } from './dream-helpers.ts';
import { rollbackMemoryDream } from './dream-rollback.ts';
import { DREAM_PAGE_MAX, PAGE_MAX, USE_DAYS_MAX } from './limits.ts';
import {
  EMPTY_HINT,
  EXPIRED_HINT,
  LIST_HINT,
  listText,
  missingTopicHint,
  NOTHING_HINT,
  SIMILAR_HINT,
  tidyText,
  TOPIC_HINT,
  topicListText,
  topicNames,
} from './list.ts';
import { backlinkMessages, relatedMessages, stateOf } from './links.ts';
import {
  deleteMemory,
  etagOf,
  holds,
  listOf,
  named,
  rollbackMemory,
  saveMemory,
  worded,
  type Writing,
} from './memories.ts';
import { memoryError } from './reasons.ts';
import type { DreamCursor, MemoryRow, RevisionCursor, Store } from './store.ts';
import { matches } from './words.ts';

/** What MemoryState gives every handler. */
export interface HandlerState {
  readonly store: Store;
  readonly transact: <T>(fn: () => T) => T;
  readonly backup: StoreHost;
  /** Sets the Alarm for work a call left. */
  readonly arm: () => Promise<void>;
}

type Call = OwnerCall<HandlerState>;

function bad(message: string): never {
  throw memoryError('BAD_REQUEST', message);
}

const writing = ({ env, request, now }: Call): Writing => ({ store: env.store, writer: callerOf(request), now });

/** What a reader needs of a memory; the rest is for the page. */
function briefMessage(row: MemoryRow, today: string): Memory {
  return create(MemorySchema, {
    name: `memories/${row.id}`,
    summary: row.summary,
    topic: row.topic,
    kind: row.kind as Kind,
    detail: row.detail,
    quote: row.quote,
    firstDay: row.first_day,
    lastDay: row.last_day,
    newsletter: row.newsletter === 1,
    mutes: listOf(row.mutes),
    state: stateOf(row, today),
    related: listOf(row.related),
    mergedInto: row.merged_into,
  });
}

/** Exact-name lookup view for an assistant: brief fields plus cues and etag for safe edits/Dream. */
function exactBriefMessage(row: MemoryRow, today: string): Memory {
  return {
    ...briefMessage(row, today),
    cues: listOf(row.cues),
    etag: etagOf(row),
  };
}

function memoryMessage(row: MemoryRow, today: string): Memory {
  return {
    ...briefMessage(row, today),
    cues: listOf(row.cues),
    createTime: timestampFromMs(row.created_at),
    updateTime: timestampFromMs(row.updated_at),
    confirmTime: timestampFromMs(row.confirmed_at),
    writer: row.writer,
    change: row.change as Change,
    revisionId: String(row.revision),
    etag: etagOf(row),
  };
}

function pageSize(asked: number, max = PAGE_MAX): number {
  if (asked < 0) bad('page_size is negative');
  return asked === 0 ? max : Math.min(asked, max);
}

const dreamCursor = (value: unknown): DreamCursor | null =>
  Array.isArray(value) && value.length === 2 && typeof value[0] === 'number' && typeof value[1] === 'string'
    ? [value[0], value[1]]
    : null;

const revisionCursor = (value: unknown): RevisionCursor | null =>
  Array.isArray(value) &&
  value.length === 3 &&
  typeof value[0] === 'number' &&
  typeof value[1] === 'string' &&
  typeof value[2] === 'number'
    ? [value[0], value[1], value[2]]
    : null;

/** Computes tidy clues: always when `includeTidy` is set, else once a week for a scheduled run. */
function tidyFor(call: Call, allRows: readonly MemoryRow[], scheduled: boolean, includeTidy: boolean): string {
  if (allRows.length === 0) return '';
  const asked = () => call.env.store.dreamAskKeys();
  if (includeTidy) return tidyText(allRows, call.now, asked());
  return scheduled && call.env.store.startTidying(weekOf(ownerDay(call.now)))
    ? tidyText(allRows, call.now, asked())
    : '';
}

/** The whole memory as a reader gets it; for a scheduled run once a week (or on demand) with what to tidy. */
function wholeList(call: Call, scheduled: boolean, includeTidy: boolean): RecallMemoriesResponse {
  const { env, now } = call;
  const today = ownerDay(now);
  const all = env.store.memories();
  const rows = all.filter((row) => holds(row, today));
  const linked = env.store.linkedIds();
  return create(RecallMemoriesResponseSchema, {
    list: listText(rows, now, undefined, linked),
    hint: rows.length === 0 ? EMPTY_HINT : LIST_HINT,
    tidy: tidyFor(call, all, scheduled, includeTidy),
  });
}

/** One exact topic expanded (L1); when absent or empty, lists the topics that currently have active memories. */
function topicList(call: Call, topic: string, includeTidy: boolean): RecallMemoriesResponse {
  const { env, now } = call;
  const today = ownerDay(now);
  const all = env.store.memories();
  const rows = all.filter((row) => holds(row, today));
  const linked = env.store.linkedIds();
  const list = topicListText(rows, topic, now, undefined, linked);
  return create(RecallMemoriesResponseSchema, {
    list,
    hint: list === '' ? missingTopicHint(topicNames(rows)) : TOPIC_HINT,
    tidy: tidyFor(call, all, false, includeTidy),
  });
}

/** What matches a sentence among what holds; a memory asked for by its name in whatever state it is, with 1-hop links. */
function found(call: Call, query: string, includeTidy: boolean): RecallMemoriesResponse {
  const today = ownerDay(call.now);
  const id = query.replace(/^memories\//, '');
  const all = call.env.store.memories();
  const exact = all.find((row) => row.id === id);
  const rows = all.filter((row) => row.id === id || holds(row, today));
  const matched = matches(rows.map(worded), query);
  const memories = matched.map(({ row }) =>
    exact !== undefined && row.id === exact.id ? exactBriefMessage(row, today) : briefMessage(row, today),
  );
  const byId = exact === undefined ? null : new Map(all.map((row) => [row.id, row]));
  const related =
    exact === undefined || byId === null ? [] : relatedMessages(call.env.store.relatedOf(exact.id), byId, today);
  const referencedBy =
    exact === undefined || byId === null ? [] : backlinkMessages(call.env.store.referencedBy(exact.id), byId, today);
  return create(RecallMemoriesResponseSchema, {
    memories,
    hint: memories.length === 0 ? NOTHING_HINT : '',
    tidy: tidyFor(call, all, false, includeTidy),
    related,
    referencedBy,
  });
}

export const handlers: ServiceHandlers<ShapeOf<typeof MemoryUiService>, Call> = {
  recallMemories(request, call) {
    const query = request.query.trim();
    const topic = request.topic.trim();
    if (Array.from(query).length > 1000) bad('query is at most 1000 characters');
    if (Array.from(topic).length > 200) bad('topic is at most 200 characters');
    if (query !== '' && topic !== '') bad('give either query or topic, not both');
    const { env, now } = call;
    const reader = request.scheduledRun ? SCHEDULE : callerOf(call.request);
    return Promise.resolve(
      env.transact(() => {
        // Reading an empty memory leaves it empty, so that an older backup that turns up later can still be restored.
        if (env.store.holdsAny()) env.store.countUse(ownerDay(now), reader, query === '' ? 'lists' : 'searches');
        if (query !== '') return found(call, query, request.includeTidy);
        if (topic !== '') return topicList(call, topic, request.includeTidy);
        return wholeList(call, request.scheduledRun, request.includeTidy);
      }),
    );
  },

  saveMemory(request, call) {
    const { env, now } = call;
    const today = ownerDay(now);
    const {
      outcome,
      row,
      similar = [],
    } = env.transact(() => {
      env.store.countUse(today, callerOf(call.request), 'saves');
      return saveMemory(writing(call), request);
    });
    const expired = row?.retired === 0 && !holds(row, today) ? EXPIRED_HINT : '';
    return Promise.resolve(
      create(SaveMemoryResponseSchema, {
        outcome,
        ...(row === undefined ? {} : { memory: memoryMessage(row, today) }),
        similar: similar.map((one) => briefMessage(one, today)),
        hint: similar.length > 0 ? SIMILAR_HINT : expired,
      }),
    );
  },

  getMemory(request, { env, now }) {
    return Promise.resolve(memoryMessage(named(env.store, request.name), ownerDay(now)));
  },

  listMemories(request, { env, now }) {
    const size = pageSize(request.pageSize);
    const after = cursorOf(bad, request.pageToken, {}, (value) => (typeof value === 'string' ? value : null)) ?? '';
    const rows = env.store.page(after, size + 1);
    const page = rows.slice(0, size);
    const last = page.at(-1);
    const today = ownerDay(now);
    return Promise.resolve(
      create(ListMemoriesResponseSchema, {
        memories: page.map((row) => memoryMessage(row, today)),
        nextPageToken: rows.length > size && last !== undefined ? encodePageToken(last.id, {}) : '',
      }),
    );
  },

  listMemoryRevisions(request, { env, now }) {
    const size = pageSize(request.pageSize);
    const id = request.name === 'memories/-' ? null : named(env.store, request.name).id;
    const parameters = { name: request.name };
    const before = cursorOf(bad, request.pageToken, parameters, revisionCursor);
    const rows = env.store.revisions(id, before, size + 1);
    const page = rows.slice(0, size);
    const last = page.at(-1);
    const today = ownerDay(now);
    return Promise.resolve(
      create(ListMemoryRevisionsResponseSchema, {
        memories: page.map((row) => memoryMessage(row, today)),
        nextPageToken:
          rows.length > size && last !== undefined
            ? encodePageToken([last.updated_at, last.id, last.revision], parameters)
            : '',
      }),
    );
  },

  rollbackMemory(request, call) {
    const row = call.env.transact(() => rollbackMemory(writing(call), request));
    return Promise.resolve(memoryMessage(row, ownerDay(call.now)));
  },

  deleteMemory(request, call) {
    call.env.transact(() => {
      deleteMemory(writing(call), request);
    });
    return Promise.resolve(create(EmptySchema));
  },

  queryMemoryUse(request, { env }) {
    const { startDay, endDay } = request;
    if (!isDay(startDay) || !isDay(endDay) || startDay > endDay) bad('the days are not a range');
    if (addDays(startDay, USE_DAYS_MAX - 1) < endDay) bad(`the range is longer than ${String(USE_DAYS_MAX)} days`);
    const uses = env.store.uses(startDay, endDay).map((row) => ({
      day: row.day,
      reader: row.reader,
      listCount: row.lists,
      searchCount: row.searches,
      saveCount: row.saves,
    }));
    return Promise.resolve(create(QueryMemoryUseResponseSchema, { uses }));
  },

  async applyMemoryDream(request, call) {
    const hash = await canonicalRequestHash(request);
    return call.env.transact(() => applyMemoryDream(writing(call), request, hash));
  },

  listMemoryDreams(request, { env, now }) {
    const size = pageSize(request.pageSize, DREAM_PAGE_MAX);
    const before = cursorOf(bad, request.pageToken, {}, dreamCursor);
    const runs = env.store.dreamRunsPage(before, size + 1);
    const page = runs.slice(0, size);
    const last = page.at(-1);
    const today = ownerDay(now);
    const memoryDreams = page.map((run) => dreamMessage(run, env.store.dreamChanges(run.dream_id), today));
    return Promise.resolve(
      create(ListMemoryDreamsResponseSchema, {
        memoryDreams,
        nextPageToken:
          runs.length > size && last !== undefined ? encodePageToken([last.created_at, last.dream_id], {}) : '',
      }),
    );
  },

  getMemoryDream(request, { env, now }) {
    const dreamId = request.name
      .trim()
      .replace(/^memoryDreams\//, '')
      .toLowerCase();
    if (!UUID4.test(dreamId)) bad('name must be memoryDreams/{uuid4}');
    const run = env.store.dreamRun(dreamId);
    if (run === undefined) throw memoryError('NOT_FOUND', 'no Memory Dream run has this name');
    return Promise.resolve(dreamMessage(run, env.store.dreamChanges(dreamId), ownerDay(now)));
  },

  rollbackMemoryDream(request, call) {
    return Promise.resolve(call.env.transact(() => rollbackMemoryDream(writing(call), request)));
  },
};

export const backupHandlers = storeBackupHandlers(memoryError);
