/**
 * The owner API (proto/mailsort/ui/v2): one handler per rpc of MailsortUiService, served by the shared transcoder inside
 * MailsortState (state.ts), after the Worker authenticated the owner and checked Origin and CSRF (http.ts). A handler
 * checks what the IDL cannot (limits.ts), reads or writes the object's SQLite (store.ts) and maps rows to messages
 * (model.ts). A mutation and its AIP-155 request log entry are one transaction; the few that write to Gmail (priority
 * setup, an undo) record their ledger rows first, make the Gmail requests through writes.ts and gmail.ts, then log the
 * answer.
 *
 * Errors are RpcErrors with a reason of mailsort.ui.v2.ErrorReason or common.errors.v1.CommonReason (reasons.ts). A
 * Gmail failure is DEPENDENCY_UNAVAILABLE (repeat it) or GMAIL_NOT_AUTHORIZED; anything else unexpected is INTERNAL.
 */
import type { ServiceHandlers, ShapeOf } from '@ziyixi/proto/http-transcoder';
import type { Label } from '@ziyixi/proto/mailsort/ui/v2/label_pb';
import {
  InitializePrioritiesResponseSchema,
  ListLabelsResponseSchema,
  ListLedgerEntriesResponseSchema,
  PreviewUnreadClassificationResponseSchema,
  UndoLedgerEntriesResponseSchema,
  MailsortUiService,
} from '@ziyixi/proto/mailsort/ui/v2/mailsort_ui_service_pb';
import { SettingsSchema, UnreadClassification_State } from '@ziyixi/proto/mailsort/ui/v2/status_pb';
import { encodePageToken } from '@ziyixi/proto/page-token';
import { cursorOf } from '@ziyixi/worker-kit/status';
import { create, type DescMessage, type JsonValue, type MessageShape } from '@ziyixi/proto/protobuf';
import { timestampMs } from '@ziyixi/proto/protobuf/wkt';
import { RpcError } from '@ziyixi/proto/rpc-status';
import { fromWire, toWire } from '@ziyixi/proto/wire-json';
import type { ModeName } from './env.ts';
import { ClassificationPromptSchema } from '@ziyixi/proto/mailsort/ui/v2/prompt_pb';
import {
  classificationPromptMessage,
  readClassificationPrompt,
  saveClassificationPrompt,
  validClassificationPrompt,
} from './classification-prompt.ts';
import type { ModelBinding } from '@ziyixi/model-router-client';
import { GoogleError, type GmailClient } from './gmail.ts';
import { effectiveLedgerRow } from './label-identity.ts';
import { ID_PATTERN, LABEL_ID_PATTERN, PAGE, UNDO_BATCH, UNDO_RANGE_MAX_MS } from './limits.ts';
import { labelMessage, ledgerMessage } from './model.ts';
import { bad, maskPaths, notFound, sortError } from './reasons.ts';
import { initializePriorities } from './priority-setup.ts';
import { classificationModels, settingsMessage, updateSettings } from './api-settings.ts';
import { labelReport, serviceStatus, summarizeMail } from './api-status.ts';
import type { Neighbours } from './neighbours.ts';
import { inspectMail } from './overview.ts';
import { prioritySetup, priorityStartedAt } from './priority.ts';
import { authState, type Budget, writeScope } from './session.ts';
import { effectiveMode, readSettings } from './settings.ts';
import type { LabelRow, LedgerRow, Store } from './store.ts';
import { endUnread, startUnread, unreadProgress } from './unread.ts';
import { executeWrites, intendUndo, undoable, type WriteContext } from './writes.ts';

/** What every handler gets from MailsortState. */
export interface ApiContext {
  readonly store: Store;
  /** The request's time (epoch milliseconds). */
  readonly now: number;
  readonly build: string;
  readonly ceiling: ModeName;
  readonly env: Parameters<typeof authState>[1] &
    Neighbours & {
      readonly MODEL_ROUTER?: ModelBinding;
      readonly DEV_FAKE_UPSTREAM?: string;
      readonly DEV_AUTH_BYPASS?: string;
    };
  readonly transact: <T>(fn: () => T) => T;
  /** Brings the alarm forward (a new mode, a rebuild, a write left for a retry). */
  readonly wake: () => Promise<void>;
  readonly alarmAt: () => Promise<number | null>;
  /** A Gmail client for this request, or why there is none. */
  readonly gmail: () => Promise<GmailClient | 'not_configured' | 'stopped'>;
  readonly budget: Budget;
  /** An alarm pass or another owner mutation is running (an unread batch or the priority setup waits for it). */
  readonly busy: () => boolean;
  /** Wait for the current pass to record its writes before stopping the owner's batch. */
  readonly betweenPasses: <T>(work: () => T) => Promise<T>;
  /** The store is being restored, or it is not known yet whether it has to be: no mutation may write to it. */
  readonly restoring: () => boolean;
}

/** The ID of `<collection>/{id}` (a Worker-made ID), or BAD_REQUEST / INVALID_LABEL. */
function idOf(name: string, collection: string): string {
  const id = name.startsWith(`${collection}/`) ? name.slice(collection.length + 1) : '';
  if (!(collection === 'labels' ? LABEL_ID_PATTERN : ID_PATTERN).test(id)) {
    if (collection === 'labels') throw sortError('INVALID_LABEL');
    bad(`not a ${collection} name`);
  }
  return id;
}

/** page_size (AIP-158): 0 means `max`, a larger value is read as `max`, a negative one is BAD_REQUEST. */
function pageSize(value: number, max: number): number {
  if (value < 0) bad('page_size is negative');
  return value === 0 ? max : Math.min(value, max);
}

const stringCursor = (cursor: JsonValue) => (typeof cursor === 'string' && cursor.length <= 64 ? cursor : null);
const numberCursor = (cursor: JsonValue) =>
  typeof cursor === 'number' && Number.isSafeInteger(cursor) ? cursor : null;

// ---- AIP-155 ---------------------------------------------------------------------------------------------------------

/** An rpc of MailsortUiService as the request log knows it: its name, and the message it answers. */
interface Rpc<Desc extends DescMessage> {
  readonly name: string;
  readonly output: Desc;
}

const RPC = MailsortUiService.method;

function replay<Desc extends DescMessage>(
  ctx: ApiContext,
  requestId: string,
  rpc: Rpc<Desc>,
  resource: string,
): MessageShape<Desc> | undefined {
  if (requestId === '') return undefined;
  const logged = ctx.store.request(requestId, ctx.now);
  if (logged === undefined) return undefined;
  if (logged.rpc !== rpc.name || logged.resource !== resource)
    bad('the request_id was used for another request (another method or resource)');
  return fromWire(rpc.output, JSON.parse(logged.response) as unknown).message;
}

/** A mutation once per request_id: the mutation and its log entry are one transaction. */
function once<Desc extends DescMessage>(
  ctx: ApiContext,
  requestId: string,
  rpc: Rpc<Desc>,
  resource: string,
  run: () => MessageShape<Desc>,
): MessageShape<Desc> {
  return ctx.transact(() => {
    const logged = replay(ctx, requestId, rpc, resource);
    if (logged !== undefined) return logged;
    checkMutation(ctx, rpc.name);
    const answer = run();
    if (requestId !== '')
      ctx.store.putRequest(requestId, rpc.name, resource, JSON.stringify(toWire(rpc.output, answer)), ctx.now);
    return answer;
  });
}

/** A mutation with Gmail requests: the replay check, the work (its own transactions), then the log entry. */
async function onceAsync<Desc extends DescMessage>(
  ctx: ApiContext,
  requestId: string,
  rpc: Rpc<Desc>,
  resource: string,
  run: () => Promise<MessageShape<Desc>>,
): Promise<MessageShape<Desc>> {
  const logged = ctx.transact(() => replay(ctx, requestId, rpc, resource));
  if (logged !== undefined) return logged;
  checkMutation(ctx, rpc.name);
  const answer = await run();
  if (requestId !== '')
    ctx.transact(() => {
      ctx.store.putRequest(requestId, rpc.name, resource, JSON.stringify(toWire(rpc.output, answer)), ctx.now);
    });
  return answer;
}

/**
 * Mutations wait for a restore until it succeeds (common.backup.v1's RESTORE_RUNNING) and for an unfinished priority
 * setup; settings stay available, except during a restore.
 */
function checkMutation(ctx: ApiContext, rpc: string): void {
  if (ctx.restoring()) throw sortError('RESTORE_RUNNING');
  if (rpc === 'UpdateSettings') return;
  // The label consolidation code is retired (2026-10-11); a state restored from its run must not be written over.
  if (ctx.store.one(`SELECT 1 AS x FROM label_merge_jobs WHERE state != 'succeeded' LIMIT 1`) !== undefined)
    throw sortError('CONSOLIDATION_ACTIVE');
  if (rpc !== 'InitializePriorities' && prioritySetup(ctx.store) !== null && priorityStartedAt(ctx.store) === 0) {
    bad('P1–P4 分级正在设置，请先完成设置。');
  }
}

// ---- Gmail from a request --------------------------------------------------------------------------------------------

async function gmailFor(ctx: ApiContext): Promise<GmailClient> {
  const client = await ctx.gmail();
  if (client === 'not_configured' || client === 'stopped') throw sortError('GMAIL_NOT_AUTHORIZED');
  return client;
}

/** Turns a Gmail failure into the API's error (auth, refused write, or a dependency to repeat). */
function gmailError(error: unknown): RpcError {
  if (error instanceof RpcError) return error;
  if (error instanceof GoogleError) {
    if (error.kind === 'auth') return sortError('GMAIL_NOT_AUTHORIZED');
    if (error.kind === 'forbidden') return sortError('GMAIL_WRITE_NOT_ALLOWED');
  }
  return sortError('DEPENDENCY_UNAVAILABLE');
}

/** The owner's writes go out only while live is in force with a write grant, read again right before each one. */
function writeContext(ctx: ApiContext, gmail: GmailClient): WriteContext {
  return {
    store: ctx.store,
    gmail,
    budget: ctx.budget,
    now: () => ctx.now,
    transact: ctx.transact,
    gate: () => (ownerWritesAllowed(ctx) ? null : 'mode_changed'),
  };
}

/** The owner's choices may be written to Gmail: live mode in force and a write grant. */
function ownerWritesAllowed(ctx: ApiContext): boolean {
  return effectiveMode(readSettings(ctx.store), ctx.ceiling) === 'live' && writeScope(ctx.store);
}

// ---- labels & ledger ----------------------------------------------------------------------------------------------------

function existingLabel(ctx: ApiContext, id: string): LabelRow {
  if (ctx.store.canonicalLabelId(id) !== id) notFound();
  return ctx.store.label(id) ?? notFound();
}

function labelsOut(rows: readonly LabelRow[]): Label[] {
  return rows.map((row) => labelMessage(row));
}

/** A ledger row as the API answers it (getLedgerEntry, UndoLedgerEntry). */
function ledgerOut(ctx: ApiContext, row: LedgerRow): ReturnType<typeof ledgerMessage> {
  const decision = ctx.store.decision(row.message_id);
  const effective = effectiveLedgerRow(ctx.store, row);
  return ledgerMessage(
    { ...effective, label_id: ctx.store.canonicalLabelId(effective.label_id) },
    {
      undoable: undoable(effective, ctx.store.ownedGmailIds()),
      subject: decision?.subject ?? null,
      sender: decision?.sender ?? null,
    },
  );
}

// ---- the handlers ----------------------------------------------------------------------------------------------------------

export const handlers: ServiceHandlers<ShapeOf<typeof MailsortUiService>, ApiContext> = {
  // labels

  async initializePriorities(request, ctx) {
    return onceAsync(ctx, request.requestId, RPC.initializePriorities, 'labels', async () => {
      try {
        const result = await initializePriorities(ctx);
        return create(InitializePrioritiesResponseSchema, {
          ...result,
          labels: result.completed ? labelsOut(ctx.store.labels()) : [],
        });
      } catch (error) {
        throw gmailError(error);
      }
    });
  },

  async previewUnreadClassification(request, ctx) {
    if (request.name !== 'unreadClassification') notFound();
    if (priorityStartedAt(ctx.store) === 0) bad('请先完成 P1–P4 分级设置。');
    if (!ownerWritesAllowed(ctx)) bad('请先恢复正式模式及 Gmail 写入授权。');
    const gmail = await gmailFor(ctx);
    const page = await gmail.unreadPage().catch((error: unknown) => {
      throw gmailError(error);
    });
    return create(PreviewUnreadClassificationResponseSchema, {
      messageCount: page.estimate ?? page.ids.length,
      lowerBound: page.nextPageToken !== undefined && page.estimate === undefined,
    });
  },

  stopUnreadClassification(request, ctx) {
    if (request.name !== 'unreadClassification') notFound();
    if (request.etag === '') bad('请刷新进度后再停止整理。');
    return ctx.betweenPasses(() =>
      once(ctx, request.requestId, RPC.stopUnreadClassification, request.etag, () => {
        const batch = unreadProgress(ctx.store, ctx.now) ?? notFound();
        if (batch.etag !== request.etag) throw sortError('ETAG_MISMATCH');
        if (batch.state !== UnreadClassification_State.SCANNING && batch.state !== UnreadClassification_State.RUNNING)
          return batch;
        endUnread(ctx.store, true);
        return unreadProgress(ctx.store, ctx.now) ?? notFound();
      }),
    );
  },

  async startUnreadClassification(request, ctx) {
    if (request.name !== 'unreadClassification') notFound();
    // The one-time recheck options are retired; an older page still offering them must reload.
    // eslint-disable-next-line @typescript-eslint/no-deprecated -- refusing the retired fields is their only use
    if (request.recheckFallback || request.recheckInitial100) throw sortError('RELOAD_REQUIRED');
    const answer = once(ctx, request.requestId, RPC.startUnreadClassification, request.name, () => {
      if (priorityStartedAt(ctx.store) === 0) bad('请先完成 P1–P4 分级设置。');
      if (!ownerWritesAllowed(ctx)) bad('请先恢复正式模式及 Gmail 写入授权。');
      if (ctx.busy()) bad('邮件正在处理，请稍后再开始整理。');
      startUnread(ctx.store, ctx.now);
      ctx.store.setMeta('next_model_at', String(ctx.now));
      return unreadProgress(ctx.store, ctx.now) ?? notFound();
    });
    await ctx.wake();
    return answer;
  },

  listLabels(request, ctx) {
    const size = pageSize(request.pageSize, PAGE);
    const after = cursorOf(bad, request.pageToken, {}, numberCursor) ?? -1;
    const rows = ctx.store.all<LabelRow>(
      `SELECT * FROM labels WHERE seq > ? AND id NOT IN (SELECT source_id FROM label_aliases) ORDER BY seq LIMIT ?`,
      after,
      size + 1,
    );
    const page = rows.slice(0, size);
    const last = page[page.length - 1];
    return Promise.resolve(
      create(ListLabelsResponseSchema, {
        labels: labelsOut(page),
        nextPageToken: rows.length > size && last !== undefined ? encodePageToken(last.seq, {}) : '',
      }),
    );
  },

  getLabel(request, ctx) {
    return Promise.resolve(labelMessage(existingLabel(ctx, ctx.store.canonicalLabelId(idOf(request.name, 'labels')))));
  },

  // the ledger

  listLedgerEntries(request, ctx) {
    const size = pageSize(request.pageSize, PAGE);
    const label = request.label === '' ? '' : ctx.store.canonicalLabelId(idOf(request.label, 'labels'));
    const before = cursorOf(bad, request.pageToken, { label }, stringCursor) ?? '￿';
    type Row = LedgerRow & { subject: string | null; sender: string | null };
    const select = `SELECT l.*, d.subject, d.sender FROM ledger l LEFT JOIN decisions d ON d.message_id = l.message_id`;
    const rows =
      label === ''
        ? ctx.store.all<Row>(`${select} WHERE l.id < ? ORDER BY l.id DESC LIMIT ?`, before, size + 1)
        : ctx.store.all<Row>(
            `${select} WHERE (l.label_id = ? OR l.label_id IN (SELECT source_id FROM label_aliases WHERE target_id = ?)) AND l.id < ? ORDER BY l.id DESC LIMIT ?`,
            label,
            label,
            before,
            size + 1,
          );
    const page = rows.slice(0, size);
    const last = page[page.length - 1];
    const owned = ctx.store.ownedGmailIds();
    return Promise.resolve(
      create(ListLedgerEntriesResponseSchema, {
        ledgerEntries: page.map((row) => {
          const effective = effectiveLedgerRow(ctx.store, row);
          return ledgerMessage(
            { ...effective, label_id: ctx.store.canonicalLabelId(effective.label_id) },
            { undoable: undoable(effective, owned), subject: row.subject, sender: row.sender },
          );
        }),
        nextPageToken: rows.length > size && last !== undefined ? encodePageToken(last.id, { label }) : '',
      }),
    );
  },

  getLedgerEntry(request, ctx) {
    return Promise.resolve(ledgerOut(ctx, ctx.store.ledgerRow(idOf(request.name, 'ledgerEntries')) ?? notFound()));
  },

  async undoLedgerEntry(request, ctx) {
    const id = idOf(request.name, 'ledgerEntries');
    return onceAsync(ctx, request.requestId, RPC.undoLedgerEntry, `ledgerEntries/${id}`, async () => {
      const row = ctx.store.ledgerRow(id) ?? notFound();
      // Merged source history is read-only; normal writes and same-ID renames keep ordinary undo.
      if (!undoable(effectiveLedgerRow(ctx.store, row), ctx.store.ownedGmailIds())) throw sortError('NOT_UNDOABLE');
      if (!writeScope(ctx.store)) throw sortError('GMAIL_WRITE_NOT_ALLOWED');
      const client = await gmailFor(ctx);
      ctx.transact(() => {
        intendUndo(ctx.store, row);
      });
      let outcome;
      try {
        outcome = await executeWrites(writeContext(ctx, client), [id], 1);
      } catch (error) {
        await ctx.wake();
        throw gmailError(error);
      }
      const after = ctx.store.ledgerRow(id) ?? notFound();
      if (after.state !== 'undone') {
        await ctx.wake();
        if (outcome.stopped || after.state === 'undo_intended') throw sortError('DEPENDENCY_UNAVAILABLE');
        throw sortError('NOT_UNDOABLE');
      }
      return ledgerOut(ctx, after);
    });
  },

  async undoLedgerEntries(request, ctx) {
    const start = request.startTime === undefined ? NaN : timestampMs(request.startTime);
    const end = request.endTime === undefined ? NaN : timestampMs(request.endTime);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start || end - start > UNDO_RANGE_MAX_MS)
      bad('the range is not valid (at most 31 days)');
    // 设置's 撤销 with a label chosen undoes that label's entries only; empty is every label's.
    const label = request.label === '' ? '' : ctx.store.canonicalLabelId(idOf(request.label, 'labels'));
    // Older than what the call before tried: an entry Gmail refuses stays applied and would come first again.
    const before = cursorOf(bad, request.resumeToken, { label }, stringCursor) ?? '￿';
    return onceAsync(ctx, request.requestId, RPC.undoLedgerEntries, 'ledgerEntries', async () => {
      if (!writeScope(ctx.store)) throw sortError('GMAIL_WRITE_NOT_ALLOWED');
      const client = await gmailFor(ctx);
      const range = `FROM ledger WHERE state = 'applied' AND superseded = 0 AND create_time >= ? AND create_time < ?
        AND (? = '' OR label_id = ?) AND id < ? AND label_id NOT IN (SELECT source_id FROM label_aliases)
        AND gmail_label_id IN (SELECT gmail_id FROM labels WHERE gmail_state = 'linked' AND gmail_id IS NOT NULL)`;
      const rows = ctx.store.all<LedgerRow>(
        `SELECT * ${range} ORDER BY id DESC LIMIT ?`,
        start,
        end,
        label,
        label,
        before,
        UNDO_BATCH,
      );
      const last = rows.at(-1)?.id ?? before;
      ctx.transact(() => {
        for (const row of rows) intendUndo(ctx.store, row);
      });
      let failed = 0;
      let stopped = true;
      try {
        const outcome = await executeWrites(
          writeContext(ctx, client),
          rows.map((row) => row.id),
          rows.length,
        );
        ({ failed, stopped } = outcome);
      } catch {
        // Not answered for: the alarm goes on with what is still intended.
      }
      if (stopped) await ctx.wake();
      const undone = rows.filter((row) => ctx.store.ledgerRow(row.id)?.state === 'undone').length;
      const remaining = ctx.store.count(`SELECT count(*) AS n ${range}`, start, end, label, label, last);
      return create(UndoLedgerEntriesResponseSchema, {
        undoneCount: undone,
        failedCount: failed,
        remainingCount: remaining,
        nextResumeToken: remaining > 0 && !stopped ? encodePageToken(last, { label }) : '',
      });
    });
  },

  // the overview

  summarizeMail: (request, ctx) => summarizeMail(request, ctx),

  inspectMail: (request, ctx) => Promise.resolve(inspectMail(ctx.store, request, ctx.now)),

  // singletons

  getLabelReport(request, ctx) {
    if (request.name !== 'labelReport') notFound();
    return Promise.resolve(labelReport(ctx));
  },

  async getServiceStatus(request, ctx) {
    if (request.name !== 'serviceStatus') notFound();
    return serviceStatus(ctx);
  },

  getClassificationPrompt(request, ctx) {
    if (request.name !== 'classificationPrompt') notFound();
    return Promise.resolve(classificationPromptMessage(readClassificationPrompt(ctx.store)));
  },

  updateClassificationPrompt(request, ctx) {
    const input = request.classificationPrompt ?? bad('classification_prompt is required');
    if (input.name !== '' && input.name !== 'classificationPrompt') notFound();
    const paths = maskPaths(request.updateMask);
    if (paths === '*' || !paths.some((path) => path === 'base_text' || path === 'personal_rules'))
      bad('update_mask must name base_text or personal_rules');
    return Promise.resolve(
      once(ctx, request.requestId, RPC.updateClassificationPrompt, 'classificationPrompt', () => {
        const current = readClassificationPrompt(ctx.store);
        if (input.etag !== '' && input.etag !== current.etag)
          throw sortError('ETAG_MISMATCH', [
            { schema: ClassificationPromptSchema, message: classificationPromptMessage(current) },
          ]);
        let next = { baseText: current.baseText, personalRules: current.personalRules };
        for (const path of paths) {
          if (path === 'base_text') next = { ...next, baseText: input.baseText };
          else if (path === 'personal_rules') next = { ...next, personalRules: input.personalRules };
          else if (path !== 'etag') bad('update_mask must name base_text or personal_rules');
        }
        if (!validClassificationPrompt(next))
          bad('base_text must be nonempty; both prompt fields together must fit 12 KiB UTF-8');
        return classificationPromptMessage(saveClassificationPrompt(ctx.store, next, ctx.now));
      }),
    );
  },

  async getSettings(request, ctx) {
    if (request.name !== 'settings') notFound();
    const models = await classificationModels(ctx.env).catch(() => []);
    return create(SettingsSchema, { ...settingsMessage(ctx, readSettings(ctx.store)), availableModels: models });
  },

  async updateSettings(request, ctx) {
    const input = request.settings ?? bad('settings is required');
    if (input.name !== '' && input.name !== 'settings') notFound();
    const paths = maskPaths(request.updateMask);
    // An explicit mask only: a client that leaves a field out must never switch the mode by accident.
    if (paths === '*') bad('update_mask must name the fields to change');
    const logged = replay(ctx, request.requestId, RPC.updateSettings, 'settings');
    if (logged !== undefined) return logged;
    const selectingModel = paths.includes('classification_model') || paths.includes('classification_effort');
    const models = selectingModel
      ? await classificationModels(ctx.env).catch(() => {
          throw sortError('DEPENDENCY_UNAVAILABLE');
        })
      : [];
    const answer = once(ctx, request.requestId, RPC.updateSettings, 'settings', () =>
      updateSettings(ctx, input, paths, models),
    );
    await ctx.wake();
    return answer;
  },
};
