/**
 * The mail_events ledger in D1. Only the coordinator Durable Object calls these.
 */
import { SUMMARY_CRASH_LIMIT } from '../core/backoff.ts';
import { briefOf } from '../core/mailbox.ts';
import * as sql from '../core/sql/ledger.ts';
import { Code, EventState, TERMINAL_STATES } from '../core/vocab.ts';
import { asStr, optStr } from './util.ts';

export const WORKER = 'worker';
export const OWNER = 'owner';

export interface EventRow {
  readonly sourceId: string;
  readonly eventId: string;
  readonly state: EventState;
  readonly version: number;
  readonly payload: string | null;
  readonly summary: string;
  readonly summaryModel: string;
  readonly todoBody: string;
  readonly todoistRequestId: string;
  readonly taskId: string;
  readonly attemptCount: number;
  readonly crashes: number;
  readonly nextAttemptAt: number;
  readonly lastErrorCode: string;
  readonly imported: boolean;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly canaryRunId: string | null;
  readonly canary: boolean;
}

export function eventRowFromD1(row: Record<string, unknown>): EventRow {
  const canaryRunId = optStr(row['canary_run_id']);
  return {
    sourceId: asStr(row['source_id']),
    eventId: asStr(row['event_id']),
    state: asStr(row['state']) as EventState,
    version: Math.trunc(Number(row['version'])),
    payload: optStr(row['payload']),
    summary: asStr(row['summary']),
    summaryModel: asStr(row['summary_model']),
    todoBody: asStr(row['todo_body']),
    todoistRequestId: asStr(row['todoist_request_id']),
    taskId: asStr(row['task_id']),
    attemptCount: Math.trunc(Number(row['attempt_count'])),
    crashes: Math.trunc(Number(row['crashes'])),
    nextAttemptAt: Math.trunc(Number(row['next_attempt_at'])),
    lastErrorCode: asStr(row['last_error_code']),
    imported: Boolean(row['imported']),
    createdAt: Math.trunc(Number(row['created_at'])),
    updatedAt: Math.trunc(Number(row['updated_at'])),
    canaryRunId,
    canary: canaryRunId !== null,
  };
}

export const Stored = {
  NEW: 'new',
  DUPLICATE: 'duplicate',
  CONFLICT: 'conflict',
} as const;
export type Stored = (typeof Stored)[keyof typeof Stored];

export const Claim = {
  NEW: 'new',
  REPLAY: 'replay',
  CONFLICT: 'conflict',
} as const;
export type Claim = (typeof Claim)[keyof typeof Claim];

export interface ActionClaim {
  readonly claim: Claim;
  readonly resultRef: string | null;
  readonly httpStatus: number | null;
}

export interface OwnerAction {
  readonly owner: string;
  readonly actionRequestId: string;
  readonly kind: string;
  readonly requestHash: string;
}

export interface CompletedSummary {
  readonly subject: string;
  readonly summary: string;
  readonly model: string;
}

export interface IngestInput {
  readonly sourceId: string;
  readonly eventId: string;
  readonly payload: string;
  readonly payloadHash: string;
  readonly now: number;
  readonly canaryRunId?: string | null;
}

export async function ingest(db: D1Database, input: IngestInput): Promise<Stored> {
  const results = await db.batch([
    db
      .prepare(sql.INGEST.sql)
      .bind(
        input.sourceId,
        input.eventId,
        input.payloadHash,
        input.payload,
        input.now,
        input.now,
        input.now,
        input.canaryRunId ?? null,
      ),
    db.prepare(sql.ARRIVAL.sql).bind(input.now, input.sourceId, input.eventId),
    db.prepare(sql.INGEST_HASH.sql).bind(input.sourceId, input.eventId),
  ]);
  if (results[0]?.meta.changes === 1) return Stored.NEW;
  const rows = (results[2]?.results ?? []) as { payload_hash?: string }[];
  return rows[0]?.payload_hash === input.payloadHash ? Stored.DUPLICATE : Stored.CONFLICT;
}

export async function getEvent(db: D1Database, sourceId: string, eventId: string): Promise<EventRow | null> {
  const row = await db.prepare(sql.EVENT.sql).bind(sourceId, eventId).first();
  return row === null ? null : eventRowFromD1(row);
}

export async function nextDue(db: D1Database, now: number): Promise<EventRow | null> {
  const row = await db.prepare(sql.NEXT_DUE.sql).bind(now).first();
  return row === null ? null : eventRowFromD1(row);
}

export async function nextWakeAt(db: D1Database): Promise<number | null> {
  const row = await db.prepare(sql.NEXT_WAKE.sql).first<{ at: number | null }>();
  return row === null || row.at === null ? null : Math.trunc(row.at);
}

export interface MutableColumns {
  readonly summary?: string;
  readonly summaryModel?: string;
  readonly todoBody?: string;
  readonly todoistRequestId?: string;
  readonly taskId?: string;
  readonly attemptCount?: number;
  readonly crashes?: number;
  readonly nextAttemptAt?: number;
}

export interface TransitionOptions {
  readonly actor: string;
  readonly now: number;
  readonly code?: string;
  readonly completed?: CompletedSummary | null;
  readonly action?: OwnerAction | null;
  readonly columns?: MutableColumns;
}

function buildStateCasStatement(
  db: D1Database,
  row: EventRow,
  to: EventState,
  params: { readonly now: number; readonly terminal: boolean; readonly cols: MutableColumns; readonly code: string },
): D1PreparedStatement {
  const { now, terminal, cols, code } = params;
  return db
    .prepare(sql.STATE_CAS.sql)
    .bind(
      to,
      now,
      terminal ? 1 : 0,
      cols.summary ?? null,
      cols.summaryModel ?? null,
      cols.todoBody ?? null,
      cols.todoistRequestId ?? null,
      cols.taskId ?? null,
      cols.attemptCount ?? null,
      cols.crashes ?? null,
      cols.nextAttemptAt ?? null,
      code,
      row.sourceId,
      row.eventId,
      row.state,
      row.version,
    );
}

function updatedRow(
  row: EventRow,
  to: EventState,
  params: {
    readonly version: number;
    readonly now: number;
    readonly terminal: boolean;
    readonly cols: MutableColumns;
    readonly code: string;
  },
): EventRow {
  const { version, now, terminal, cols, code } = params;
  return {
    ...row,
    summary: cols.summary ?? row.summary,
    summaryModel: cols.summaryModel ?? row.summaryModel,
    todoBody: cols.todoBody ?? row.todoBody,
    todoistRequestId: cols.todoistRequestId ?? row.todoistRequestId,
    taskId: cols.taskId ?? row.taskId,
    attemptCount: cols.attemptCount ?? row.attemptCount,
    crashes: cols.crashes ?? row.crashes,
    nextAttemptAt: cols.nextAttemptAt ?? row.nextAttemptAt,
    state: to,
    version,
    updatedAt: now,
    lastErrorCode: code,
    payload: terminal ? null : row.payload,
  };
}

export async function transition(
  db: D1Database,
  row: EventRow,
  to: EventState,
  options: TransitionOptions,
): Promise<EventRow | null> {
  const { actor, now, code = '', completed = null, action = null } = options;
  if (completed !== null && action !== null) {
    throw new TypeError('a transition records a completed summary or an owner action, not both');
  }
  const terminal = TERMINAL_STATES.has(to);
  const cols: MutableColumns = terminal ? { summary: '', todoBody: '', ...options.columns } : { ...options.columns };
  const version = row.version + 1;
  const statements: D1PreparedStatement[] = [
    buildStateCasStatement(db, row, to, { now, terminal, cols, code }),
    db.prepare(sql.TRANSITION.sql).bind(now, row.state, to, code, actor, row.sourceId, row.eventId, version),
  ];
  if (completed !== null && completed.summary) {
    statements.push(
      db
        .prepare(sql.COMPLETE_SUMMARY.sql)
        .bind(
          now,
          completed.subject,
          completed.summary,
          completed.model,
          briefOf(completed.summary),
          row.sourceId,
          row.eventId,
          version,
        ),
    );
  }
  if (action !== null) {
    statements.push(
      db
        .prepare(sql.ACTION_WITH_TRANSITION.sql)
        .bind(
          action.owner,
          action.actionRequestId,
          action.kind,
          action.requestHash,
          now,
          row.sourceId,
          row.eventId,
          version,
        ),
    );
  }
  const results = await db.batch(statements);
  if (results[0]?.meta.changes !== 1) return null;
  return updatedRow(row, to, { version, now, terminal, cols, code });
}

/** Ends the work on a mail that will not get a summary by itself: the owner sees it and may ask again. */
export async function stopAtMail(db: D1Database, row: EventRow, now: number, crashes: number): Promise<void> {
  await transition(db, row, row.canary ? EventState.IGNORED : EventState.FAILED_SUMMARY, {
    actor: WORKER,
    now,
    code: Code.PROCESSING_INTERRUPTED_LIMIT,
    columns: { crashes, nextAttemptAt: 0 },
  });
}

export interface Interruption {
  /** The mail of a catalog operation, which goes back to where the operation found it. */
  readonly held: string | null;
  /** The mail whose start D1 did not confirm: D1 failed and not the mail, so it does not count as a crash. */
  readonly unconfirmed: string | null;
  /** The mail whose summary has ended, and D1 does not know yet (ending.ts). */
  readonly ended: string | null;
}

/** Takes back every summary that was begun and has no end. */
export async function recoverInterrupted(
  db: D1Database,
  now: number,
  { held, unconfirmed, ended }: Interruption,
): Promise<void> {
  const rows = (await db.prepare(sql.INTERRUPTED.sql).all()).results;
  for (const raw of rows) {
    const row = eventRowFromD1(raw);
    if (row.eventId === ended) continue;
    const crashes = row.eventId === unconfirmed ? row.crashes : row.crashes + 1;
    if (crashes >= SUMMARY_CRASH_LIMIT) {
      await stopAtMail(db, row, now, crashes);
    } else if (row.eventId === held && !row.canary) {
      await transition(db, row, EventState.FAILED_SUMMARY, {
        actor: WORKER,
        now,
        code: Code.SUMMARY_FAILED,
        columns: { crashes, nextAttemptAt: 0 },
      });
    } else {
      await transition(db, row, EventState.PENDING, {
        actor: WORKER,
        now,
        columns: { crashes, nextAttemptAt: now },
      });
    }
  }
}

interface OwnerActionRow {
  readonly request_hash: string;
  readonly result_ref: string | null;
  readonly http_status: number | null;
}

function toClaim(row: OwnerActionRow | null | undefined, requestHash: string): ActionClaim {
  if (row == null) return { claim: Claim.NEW, resultRef: null, httpStatus: null };
  if (row.request_hash !== requestHash) return { claim: Claim.CONFLICT, resultRef: null, httpStatus: null };
  return {
    claim: Claim.REPLAY,
    resultRef: row.result_ref,
    httpStatus: row.http_status === null ? null : Math.trunc(row.http_status),
  };
}

export async function findAction(
  db: D1Database,
  owner: string,
  actionRequestId: string,
  requestHash: string,
): Promise<ActionClaim> {
  const row = await db.prepare(sql.OWNER_ACTION.sql).bind(owner, actionRequestId).first<OwnerActionRow>();
  return toClaim(row, requestHash);
}

export interface ClaimActionInput {
  readonly owner: string;
  readonly actionRequestId: string;
  readonly kind: string;
  readonly requestHash: string;
  readonly now: number;
}

export async function claimAction(db: D1Database, input: ClaimActionInput): Promise<ActionClaim> {
  const results = await db.batch([
    db.prepare(sql.ACTION_CLAIM.sql).bind(input.owner, input.actionRequestId, input.kind, input.requestHash, input.now),
    db.prepare(sql.OWNER_ACTION.sql).bind(input.owner, input.actionRequestId),
  ]);
  if (results[0]?.meta.changes === 1) return { claim: Claim.NEW, resultRef: null, httpStatus: null };
  const row = (results[1]?.results ?? [])[0] as OwnerActionRow | undefined;
  return toClaim(row, input.requestHash);
}

export async function finishAction(
  db: D1Database,
  owner: string,
  actionRequestId: string,
  resultRef: string | null,
  httpStatus: number,
): Promise<void> {
  await db.prepare(sql.ACTION_FINISH.sql).bind(resultRef, httpStatus, owner, actionRequestId).run();
}

export async function releaseAction(db: D1Database, owner: string, actionRequestId: string): Promise<void> {
  await db.prepare(sql.ACTION_RELEASE.sql).bind(owner, actionRequestId).run();
}

export interface TakeOverInput {
  readonly owner: string;
  readonly actionRequestId: string;
  readonly requestHash: string;
  readonly now: number;
  readonly staleBefore: number;
}

export async function takeOverAction(db: D1Database, input: TakeOverInput): Promise<boolean> {
  const result = await db
    .prepare(sql.ACTION_TAKEOVER.sql)
    .bind(input.now, input.owner, input.actionRequestId, input.requestHash, input.staleBefore)
    .run();
  return result.meta.changes === 1;
}
