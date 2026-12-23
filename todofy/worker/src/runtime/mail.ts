/**
 * Todofy's Mail entry, todofy.mail.v1 MailService (proto/todofy/mail/v1), inside TodofyCore.
 */
import { create, type DescMessage, type Message } from '@ziyixi/proto/protobuf';
import { timestampFromDate, timestampMs } from '@ziyixi/proto/protobuf/wkt';
import {
  BatchGetMailItemsRequestSchema,
  BatchGetMailItemsResponseSchema,
  CountMailItemsRequestSchema,
  CountMailItemsResponseSchema,
  DeleteMailSummariesRequestSchema,
  DeleteMailSummariesResponseSchema,
  DismissMailItemsRequestSchema,
  DismissMailItemsResponseSchema,
  GetMailInboxRequestSchema,
  GetMailItemRequestSchema,
  ListMailItemsRequestSchema,
  ListMailItemsResponseSchema,
  MailInboxSchema,
  MailItemSchema,
  MailReadyItemSchema,
  MarkMailConvertedRequestSchema,
  PollMailReadyRequestSchema,
  PollMailReadyResponseSchema,
  type BatchGetMailItemsRequest,
  type BatchGetMailItemsResponse,
  type CountMailItemsRequest,
  type CountMailItemsResponse,
  type DeleteMailSummariesRequest,
  type DeleteMailSummariesResponse,
  type DismissMailItemsRequest,
  type DismissMailItemsResponse,
  type GetMailInboxRequest,
  type GetMailItemRequest,
  type ListMailItemsRequest,
  type ListMailItemsResponse,
  type MailInbox,
  type MailItem,
  type MarkMailConvertedRequest,
  type PollMailReadyRequest,
  type PollMailReadyResponse,
} from '@ziyixi/proto/todofy/mail/v1/mail_service_pb';
import { fromWire, toWire, WireJsonError } from '@ziyixi/proto/wire-json';
import { DAY } from '../core/backoff.ts';
import { MAX_CARRYOVER_DAYS, utf8Cut } from '../core/carryover.ts';
import * as mailbox from '../core/mailbox.ts';
import { NO_SUBJECT } from '../core/render.ts';
import * as sql from '../core/sql/mailbox.ts';
import { LATEST_REPORT_TIME } from '../core/sql/reports.ts';
import { flag, sourceId, type Env } from '../env.ts';
import type { LedgerBackup } from './backup.ts';
import { asStr, errorName, nowS } from './util.ts';

export const DEFAULT_PAGE = 25;
export const MAX_PAGE = 50;
export const MAX_DELETE = 200;
export const MAX_BATCH = 100;
/** CountMailItems counts from at most this long ago, over at most this many summaries (a day has about seventy). */
export const MAX_COUNT_SPAN = 8 * DAY;
const MAX_COUNT_ROWS = 2000;
export const MAX_SUMMARY_BYTES = 64 << 10;
const MAX_CURSOR = 9_223_372_036_854_775_807n;
const CURSOR = /^(?:0|[1-9][0-9]{0,18})$/;
const COLLECTION = 'mailItems/';
const WRITES = new Set(['MarkMailConverted', 'DismissMailItems', 'DeleteMailSummaries']);
const RETRY_AFTER: Readonly<Record<string, number>> = { UNAVAILABLE: 30, MAINTENANCE: 300 };

export type MailAnswer = { readonly ok: string } | { readonly error: string; readonly retry_after: number | null };

export interface MailCore {
  readonly env: Env;
  readonly backup: LedgerBackup;
}

export class MailError extends Error {
  readonly reason: string;

  constructor(reason: string) {
    super(reason);
    this.name = 'MailError';
    this.reason = reason;
  }
}

function checkId(value: string): string {
  try {
    return mailbox.checkId(value);
  } catch {
    throw new MailError('BAD_REQUEST');
  }
}

function parseEventId(name: string): string {
  if (!name.startsWith(COLLECTION)) throw new MailError('BAD_REQUEST');
  return checkId(name.slice(COLLECTION.length));
}

function isPending(row: Record<string, unknown>): boolean {
  return !row['imported'] && row['triaged_at'] === null;
}

async function toMailItem(row: Record<string, unknown>, includeSummary = false): Promise<MailItem> {
  const eventId = asStr(row['event_id']);
  const subject = asStr(row['subject']);
  const briefRaw = asStr(row['brief']);
  const head = asStr(row['head']);
  const summaryText = includeSummary ? utf8Cut(asStr(row['summary']), MAX_SUMMARY_BYTES) : '';
  const etag = await mailbox.itemEtag({
    event_id: row['event_id'],
    created_at: row['created_at'],
    subject: row['subject'],
    task_id: row['task_id'],
    triaged_at: row['triaged_at'],
  });
  return create(MailItemSchema, {
    name: COLLECTION + eventId,
    id: eventId,
    title: subject.trim() ? subject : NO_SUBJECT,
    brief: mailbox.storedBrief(briefRaw, head),
    receiveTime: timestampFromDate(new Date(Math.trunc(Number(row['received_at'])) * 1000)),
    hasSummary: Boolean(row['has_summary']),
    etag,
    taskId: asStr(row['task_id']),
    summary: summaryText,
    pending: isPending(row),
    needsAction: Boolean(row['needs_action']),
  });
}

async function fetchRow(core: MailCore, eventId: string): Promise<Record<string, unknown> | null> {
  return await core.env.DB.prepare(sql.ITEM.sql).bind(sourceId(core.env), eventId).first();
}

async function handleList(core: MailCore, request: ListMailItemsRequest): Promise<ListMailItemsResponse> {
  const size = request.pageSize || DEFAULT_PAGE;
  if (size < 1 || size > MAX_PAGE) throw new MailError('BAD_REQUEST');
  let cursor: readonly [number, string];
  try {
    cursor = mailbox.pageCursor(request.pageToken);
  } catch {
    throw new MailError('BAD_REQUEST');
  }
  const query = request.needsActionOnly ? sql.NATIVE_ITEMS_NEEDING_ACTION : sql.NATIVE_ITEMS;
  const rows = (
    await core.env.DB.prepare(query.sql)
      .bind(sourceId(core.env), cursor[0], cursor[1], size + 1)
      .all()
  ).results;
  const items = await Promise.all(rows.slice(0, size).map((row) => toMailItem(row, false)));
  const lastRow = rows[size - 1];
  const nextPageToken =
    rows.length > size && lastRow !== undefined
      ? mailbox.nextPage({ created_at: lastRow['created_at'], event_id: lastRow['event_id'] })
      : '';
  return create(ListMailItemsResponseSchema, { mailItems: items, nextPageToken });
}

async function handleGet(core: MailCore, request: GetMailItemRequest): Promise<MailItem> {
  const row = await fetchRow(core, parseEventId(request.name));
  if (row === null) throw new MailError('NOT_FOUND');
  return await toMailItem(row, true);
}

async function handleBatchGet(core: MailCore, request: BatchGetMailItemsRequest): Promise<BatchGetMailItemsResponse> {
  const ids = encodeEventIds(request.names.map(parseEventId), MAX_BATCH);
  const rows = (await core.env.DB.prepare(sql.ITEMS_BY_ID.sql).bind(sourceId(core.env), ids).all()).results;
  const items = new Map(
    await Promise.all(
      rows.map(async (row): Promise<[string, MailItem]> => [asStr(row['event_id']), await toMailItem(row)]),
    ),
  );
  return create(BatchGetMailItemsResponseSchema, {
    mailItems: request.names.map((name) => items.get(parseEventId(name))).filter((item) => item !== undefined),
  });
}

/** The middle of sorted numbers (the lower of two), or undefined without any. */
function median(sorted: readonly number[]): number | undefined {
  return sorted[Math.floor((sorted.length - 1) / 2)];
}

/** The newest daily report: when it was made and from how much mail; nothing before the first. */
function reportOf(row: Record<string, number> | undefined) {
  if (row === undefined) return {};
  const { computed_at: at = 0, task_count: mail = 0 } = row;
  return { reportTime: timestampFromDate(new Date(at * 1000)), reportMailCount: mail };
}

async function handleCount(core: MailCore, request: CountMailItemsRequest): Promise<CountMailItemsResponse> {
  const now = nowS();
  const since = request.startTime === undefined ? Infinity : Math.floor(timestampMs(request.startTime) / 1000);
  if (since > now || since < now - MAX_COUNT_SPAN) throw new MailError('BAD_REQUEST');
  const db = core.env.DB;
  const source = sourceId(core.env);
  const [counted, written, reported] = await db.batch<Record<string, number>>([
    db.prepare(sql.DAY_COUNTS.sql).bind(source, since),
    db.prepare(sql.DAY_SUMMARIES.sql).bind(source, since, MAX_COUNT_ROWS),
    db.prepare(LATEST_REPORT_TIME.sql),
  ]);
  // An aggregate without groups always answers one row.
  const { received = 0, summarized = 0, failed = 0, waiting = 0 } = counted?.results[0] ?? {};
  const summaries = written?.results ?? [];
  const seconds = median(summaries.map((row) => Math.max(0, row['seconds'] ?? 0)).sort((a, b) => a - b));
  return create(CountMailItemsResponseSchema, {
    receivedCount: received,
    summarizedCount: summarized,
    failedCount: failed,
    waitingCount: waiting,
    convertedCount: summaries.filter((row) => row['converted'] === 1).length,
    ...(seconds === undefined ? {} : { summaryMedianSeconds: seconds }),
    ...reportOf(reported?.results[0]),
  });
}

async function handleInbox(core: MailCore, request: GetMailInboxRequest): Promise<MailInbox> {
  if (request.name !== 'mailInbox') throw new MailError('BAD_REQUEST');
  const db = core.env.DB;
  const now = nowS();
  const [pending, carried, acting] = await db.batch<{ n: number }>([
    db.prepare(sql.NATIVE_COUNT.sql),
    db.prepare(sql.PENDING_BETWEEN.sql).bind(now - MAX_CARRYOVER_DAYS * DAY, now - DAY),
    db.prepare(sql.NEEDS_ACTION_COUNT.sql),
  ]);
  return create(MailInboxSchema, {
    name: 'mailInbox',
    pendingCount: Math.trunc(pending?.results[0]?.n ?? 0),
    carryoverCount: Math.trunc(carried?.results[0]?.n ?? 0),
    needsActionCount: Math.trunc(acting?.results[0]?.n ?? 0),
  });
}

async function handlePoll(core: MailCore, request: PollMailReadyRequest): Promise<PollMailReadyResponse> {
  const { cursor } = request;
  const db = core.env.DB;
  if (request.baseline) {
    if (cursor) throw new MailError('BAD_REQUEST');
    const head = await db.prepare(sql.READY_HEAD.sql).first<{ id: number }>();
    return create(PollMailReadyResponseSchema, { cursor: String(head?.id ?? 0) });
  }
  if (!CURSOR.test(cursor) || BigInt(cursor) > MAX_CURSOR) throw new MailError('BAD_REQUEST');
  const rows = (
    await db
      .prepare(sql.READY_PAGE.sql)
      .bind(cursor)
      .all<{ id: number; event_id: string | null; created_at: number | null }>()
  ).results;
  if (rows.length === 0 && BigInt(cursor) > 0n) {
    const head = await db.prepare(sql.READY_HEAD.sql).first<{ id: number }>();
    if (BigInt(cursor) > BigInt(Math.trunc(head?.id ?? 0))) {
      throw new MailError('CURSOR_RESET_REQUIRED');
    }
  }
  const lastRow = rows[rows.length - 1];
  return create(PollMailReadyResponseSchema, {
    cursor: lastRow !== undefined ? String(lastRow.id) : cursor,
    mailItems: rows
      .filter((row): row is { id: number; event_id: string; created_at: number } => row.event_id !== null)
      .map((row) =>
        create(MailReadyItemSchema, {
          eventId: row.event_id,
          readyTime: timestampFromDate(new Date(Math.trunc(row.created_at) * 1000)),
        }),
      ),
  });
}

async function handleMarkConverted(core: MailCore, request: MarkMailConvertedRequest): Promise<MailItem> {
  const eventId = parseEventId(request.name);
  const taskId = checkId(request.taskId);
  if (!request.etag) throw new MailError('BAD_REQUEST');
  let row = await fetchRow(core, eventId);
  if (row !== null && isPending(row)) {
    const currentEtag = await mailbox.itemEtag({
      event_id: row['event_id'],
      created_at: row['created_at'],
      subject: row['subject'],
      task_id: row['task_id'],
      triaged_at: row['triaged_at'],
    });
    if (request.etag !== currentEtag) throw new MailError('ETAG_MISMATCH');
    const db = core.env.DB;
    const [marked, after] = await db.batch<Record<string, unknown>>([
      db.prepare(sql.MARK_CONVERTED.sql).bind(taskId, nowS(), eventId, asStr(row['task_id'])),
      db.prepare(sql.ITEM.sql).bind(sourceId(core.env), eventId),
    ]);
    row = after?.results[0] ?? null;
    if (marked?.meta.changes === 1 && row !== null) return await toMailItem(row, false);
    if (row !== null && isPending(row)) throw new MailError('ETAG_MISMATCH');
  }
  if (row === null) throw new MailError('NOT_FOUND');
  if (row['triaged_at'] !== null && asStr(row['task_id']) === taskId) return await toMailItem(row, false);
  throw new MailError('NOT_PENDING');
}

function encodeEventIds(ids: readonly string[], max = MAX_DELETE): string {
  if (ids.length < 1 || ids.length > max || new Set(ids).size !== ids.length) {
    throw new MailError('BAD_REQUEST');
  }
  return JSON.stringify(ids.map((id) => checkId(id)));
}

async function handleDismiss(core: MailCore, request: DismissMailItemsRequest): Promise<DismissMailItemsResponse> {
  const ids = [...request.eventIds];
  const bound = encodeEventIds(ids);
  const db = core.env.DB;
  const [pending] = await db.batch<{ event_id: string }>([
    db.prepare(sql.PENDING_EVENTS.sql).bind(bound),
    db.prepare(sql.DISMISS.sql).bind(nowS(), bound),
  ]);
  const dismissed = new Set((pending?.results ?? []).map((row) => row.event_id));
  return create(DismissMailItemsResponseSchema, {
    dismissedEventIds: ids.filter((id) => dismissed.has(id)),
    keptEventIds: ids.filter((id) => !dismissed.has(id)),
  });
}

async function handleDelete(core: MailCore, request: DeleteMailSummariesRequest): Promise<DeleteMailSummariesResponse> {
  const ids = [...request.eventIds];
  const bound = encodeEventIds(ids);
  const db = core.env.DB;
  const [, remaining] = await db.batch<{ event_id: string }>([
    db.prepare(sql.FORGET_EVENTS.sql).bind(bound),
    db.prepare(sql.EXISTING_EVENTS.sql).bind(bound),
  ]);
  const kept = new Set((remaining?.results ?? []).map((row) => row.event_id));
  return create(DeleteMailSummariesResponseSchema, {
    deletedEventIds: ids.filter((id) => !kept.has(id)),
    keptEventIds: ids.filter((id) => kept.has(id)),
  });
}

interface MethodEntry {
  readonly input: DescMessage;
  readonly output: DescMessage;
  readonly run: (core: MailCore, request: Message) => Promise<Message>;
}

const METHODS: Readonly<Record<string, MethodEntry>> = {
  ListMailItems: {
    input: ListMailItemsRequestSchema,
    output: ListMailItemsResponseSchema,
    run: (c, r) => handleList(c, r as ListMailItemsRequest),
  },
  GetMailItem: {
    input: GetMailItemRequestSchema,
    output: MailItemSchema,
    run: (c, r) => handleGet(c, r as GetMailItemRequest),
  },
  BatchGetMailItems: {
    input: BatchGetMailItemsRequestSchema,
    output: BatchGetMailItemsResponseSchema,
    run: (c, r) => handleBatchGet(c, r as BatchGetMailItemsRequest),
  },
  CountMailItems: {
    input: CountMailItemsRequestSchema,
    output: CountMailItemsResponseSchema,
    run: (c, r) => handleCount(c, r as CountMailItemsRequest),
  },
  MarkMailConverted: {
    input: MarkMailConvertedRequestSchema,
    output: MailItemSchema,
    run: (c, r) => handleMarkConverted(c, r as MarkMailConvertedRequest),
  },
  DismissMailItems: {
    input: DismissMailItemsRequestSchema,
    output: DismissMailItemsResponseSchema,
    run: (c, r) => handleDismiss(c, r as DismissMailItemsRequest),
  },
  DeleteMailSummaries: {
    input: DeleteMailSummariesRequestSchema,
    output: DeleteMailSummariesResponseSchema,
    run: (c, r) => handleDelete(c, r as DeleteMailSummariesRequest),
  },
  GetMailInbox: {
    input: GetMailInboxRequestSchema,
    output: MailInboxSchema,
    run: (c, r) => handleInbox(c, r as GetMailInboxRequest),
  },
  PollMailReady: {
    input: PollMailReadyRequestSchema,
    output: PollMailReadyResponseSchema,
    run: (c, r) => handlePoll(c, r as PollMailReadyRequest),
  },
};

function isBugError(error: unknown): boolean {
  return (
    error instanceof WireJsonError ||
    error instanceof TypeError ||
    error instanceof RangeError ||
    error instanceof ReferenceError ||
    error instanceof SyntaxError
  );
}

export async function handleMail(core: MailCore, method: string, text: string): Promise<MailAnswer> {
  try {
    const entry = METHODS[method];
    if (entry === undefined) throw new MailError('NOT_FOUND');
    let request: Message;
    try {
      request = fromWire(entry.input, JSON.parse(text), { strict: true }).message;
    } catch (error) {
      if (error instanceof SyntaxError || error instanceof WireJsonError) throw new MailError('BAD_REQUEST');
      throw error;
    }
    if (WRITES.has(method)) {
      if (flag(core.env, 'MAINTENANCE_MODE')) throw new MailError('MAINTENANCE');
      if (core.backup.holdsLedger()) throw new MailError('UNAVAILABLE');
    }
    if (!(await core.backup.serves())) throw new MailError('UNAVAILABLE');
    const response = await entry.run(core, request);
    return { ok: JSON.stringify(toWire(entry.output, response)) };
  } catch (error) {
    if (error instanceof MailError) {
      return { error: error.reason, retry_after: RETRY_AFTER[error.reason] ?? null };
    }
    if (isBugError(error)) {
      const rpc = Object.hasOwn(METHODS, method) ? method : null;
      console.log(JSON.stringify({ mail: 'internal', rpc, error: errorName(error) }));
      return { error: 'INTERNAL', retry_after: null };
    }
    return { error: 'UNAVAILABLE', retry_after: RETRY_AFTER['UNAVAILABLE'] ?? null };
  }
}
