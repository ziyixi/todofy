/**
 * The owner API (proto/mailsort/ui/v2): one handler per rpc of MailsortUiService, served by the shared transcoder inside
 * MailsortState (state.ts), after the Worker authenticated the owner and checked Origin and CSRF (http.ts). A handler
 * checks what the IDL cannot (limits.ts), reads or writes the object's SQLite (store.ts) and maps rows to messages
 * (model.ts). A mutation and its AIP-155 request log entry are one transaction; the few that write to Gmail (an owner's
 * review choice in live mode, an undo, a label rename, SyncLabels) record their ledger rows first, make the Gmail
 * requests through writes.ts and gmail.ts, then log the answer.
 *
 * Errors are RpcErrors with a reason of mailsort.ui.v2.ErrorReason or common.errors.v1.CommonReason (reasons.ts). A
 * Gmail failure is DEPENDENCY_UNAVAILABLE (repeat it) or GMAIL_NOT_AUTHORIZED; anything else unexpected is INTERNAL.
 */
import { copyStale } from '@ziyixi/backup-copy';
import {
  BACKUP_STALE_MS,
  backupStatusView,
  RESTORE_REFUSALS,
  restoreView,
  secondCopyView,
  type BackupStorage,
} from '@ziyixi/backup-kit';
import type { BackupReport } from '@ziyixi/backup-kit/host';
import { BackupStatusSchema, type BackupStatus } from '@ziyixi/proto/common/backup/v1/backup_pb';
import type { BackupService } from '@ziyixi/proto/common/backup/v1/backup_service_pb';
import type { ServiceHandlers, ShapeOf } from '@ziyixi/proto/http-transcoder';
import { LabelSchema, type Label } from '@ziyixi/proto/mailsort/ui/v2/label_pb';
import {
  ListExamplesResponseSchema,
  InitializePrioritiesResponseSchema,
  ListLabelsResponseSchema,
  ListLedgerEntriesResponseSchema,
  ListReviewItemsResponseSchema,
  PreviewUnreadClassificationResponseSchema,
  SyncLabelsResponseSchema,
  UndoLedgerEntriesResponseSchema,
  MailsortUiService,
} from '@ziyixi/proto/mailsort/ui/v2/mailsort_ui_service_pb';
import { SettingsSchema, UnreadClassification_State } from '@ziyixi/proto/mailsort/ui/v2/status_pb';
import { encodePageToken } from '@ziyixi/proto/page-token';
import { cursorOf } from '@ziyixi/worker-kit/status';
import { create, type DescMessage, type JsonValue, type MessageShape } from '@ziyixi/proto/protobuf';
import { EmptySchema, timestampMs } from '@ziyixi/proto/protobuf/wkt';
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
import { deleteExample, deleteExamplesOfLabel } from './examples.ts';
import { setVerdict } from './feedback.ts';
import { GoogleError, type GmailClient } from './gmail.ts';
import { newEtag, shortId } from './ids.ts';
import { canonicalDecision, canonicalReview, effectiveLedgerRow } from './label-identity.ts';
import {
  DESCRIPTION_MAX,
  ID_PATTERN,
  LABEL_ID_PATTERN,
  LABELS_MAX,
  NONE,
  PAGE,
  UNDO_BATCH,
  UNDO_RANGE_MAX_MS,
} from './limits.ts';
import { exampleMessage, labelMessage, ledgerMessage, replayMessage, reviewMessage } from './model.ts';
import { labelIdFor, ownerPath, treeConflict } from './paths.ts';
import { bad, maskPaths, notFound, sortError } from './reasons.ts';
import { replaySummary } from './replay.ts';
import { restoreProgress, restoreState, restoreUnfinished, startRestore } from './restore.ts';
import { initializePriorities } from './priority-setup.ts';
import { classificationModels, settingsMessage, updateSettings } from './api-settings.ts';
import { labelReport, serviceStatus, summarizeMail } from './api-status.ts';
import type { Neighbours } from './neighbours.ts';
import { inspectMail } from './overview.ts';
import { syncLabelRows } from './label-sync.ts';
import { prioritySetup, priorityStartedAt } from './priority.ts';
import { authState, type Budget, writeScope } from './session.ts';
import { effectiveMode, readSettings } from './settings.ts';
import type { DecisionRow, LabelRow, LedgerRow, ReviewRow, Store } from './store.ts';
import { endUnread, startUnread, unreadProgress } from './unread.ts';
import {
  cancelAutomatic,
  ensureGmailLabel,
  executeWrites,
  hasSublabels,
  intend,
  intendUndo,
  undoable,
  userLabelsByName,
  type WriteContext,
} from './writes.ts';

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
  /** The object's storage: what a restore fills (restore.ts), and its state. */
  readonly storage: BackupStorage;
  /** The private bucket of the daily backups (BACKUPS), when bound. */
  readonly backups: R2Bucket | undefined;
  /** What the daily backup and its second copy say of themselves. */
  readonly backup: () => BackupReport;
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
 * setup, and leave the fixed P1-P4 labels alone; settings stay available, except during a restore. A restore
 * (BackupService's RestoreBackup) checks its own target (restore.ts).
 */
function checkMutation(ctx: ApiContext, rpc: string): void {
  if (restoreUnfinished(ctx.storage)) throw sortError('RESTORE_RUNNING');
  if (rpc === 'UpdateSettings') return;
  // The label consolidation code is retired (2026-10-11); a state restored from its run must not be written over.
  if (ctx.store.one(`SELECT 1 AS x FROM label_merge_jobs WHERE state != 'succeeded' LIMIT 1`) !== undefined)
    throw sortError('CONSOLIDATION_ACTIVE');
  if (rpc !== 'InitializePriorities' && prioritySetup(ctx.store) !== null && priorityStartedAt(ctx.store) === 0) {
    bad('P1–P4 分级正在设置，请先完成设置。');
  }
  if (
    priorityStartedAt(ctx.store) > 0 &&
    ['CreateLabel', 'UpdateLabel', 'DeleteLabel', 'SyncLabels', 'RemoveTrustedDomain'].includes(rpc)
  ) {
    bad('当前使用固定的 P1–P4 分级，请刷新页面。');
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

/** Runs the ledger rows `ids` now; a failure to reach Gmail leaves them for the alarm. */
async function flush(ctx: ApiContext, ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return;
  const client = await ctx.gmail();
  if (client === 'not_configured' || client === 'stopped') {
    await ctx.wake();
    return;
  }
  try {
    const outcome = await executeWrites(writeContext(ctx, client), ids, ids.length);
    if (outcome.stopped) await ctx.wake();
  } catch {
    await ctx.wake();
  }
}

/** The owner's choices may be written to Gmail: live mode in force and a write grant. */
function ownerWritesAllowed(ctx: ApiContext): boolean {
  return effectiveMode(readSettings(ctx.store), ctx.ceiling) === 'live' && writeScope(ctx.store);
}

// ---- labels -------------------------------------------------------------------------------------------------------------

function existingLabel(ctx: ApiContext, id: string): LabelRow {
  if (ctx.store.canonicalLabelId(id) !== id) notFound();
  return ctx.store.label(id) ?? notFound();
}

function labelOut(ctx: ApiContext, row: LabelRow): Label {
  return labelMessage(row, ctx.store.exampleCounts().get(row.id) ?? 0, ctx.store.trustedDomains(row.id));
}

/** Every label (one read of the examples' counts and one of the trusted domains), in the labels' order. */
function labelsOut(store: Store, rows: readonly LabelRow[]): Label[] {
  const counts = store.exampleCounts();
  const domains = store.allTrustedDomains();
  return rows.map((row) => labelMessage(row, counts.get(row.id) ?? 0, domains.get(row.id) ?? []));
}

/** New writes use a single English name; historical paths remain readable. */
function checkDisplayName(ctx: ApiContext, name: string, exceptId = ''): string {
  const value = ownerPath(name);
  if (value === null) throw sortError('INVALID_LABEL');
  if (treeConflict(value, ctx.store.labelPaths(exceptId)) !== null) throw sortError('INVALID_LABEL');
  return value;
}

function checkDescription(text: string): string {
  if (Array.from(text).length > DESCRIPTION_MAX) throw sortError('INVALID_LABEL');
  return text.trim();
}

function labelEtag(ctx: ApiContext, row: LabelRow, etag: string): void {
  if (etag !== '' && etag !== row.etag)
    throw sortError('ETAG_MISMATCH', [{ schema: LabelSchema, message: labelOut(ctx, row) }]);
}

/**
 * Renames a linked label to an English leaf. The store holds the planned name before the guarded Gmail write;
 * a failure restores the old value. Existing grouping labels are never adopted by a rename.
 */
async function renameInGmail(ctx: ApiContext, before: LabelRow, gmailId: string, path: string): Promise<void> {
  if (!writeScope(ctx.store) || effectiveMode(readSettings(ctx.store), ctx.ceiling) === 'off')
    throw sortError('GMAIL_WRITE_NOT_ALLOWED');
  const client = await gmailFor(ctx);
  ctx.transact(() => ctx.store.run(`UPDATE labels SET display_name = ? WHERE id = ?`, path, before.id));
  try {
    const existing = userLabelsByName(await client.labels());
    if (hasSublabels(existing, path)) throw sortError('INVALID_LABEL');
    await client.renameLabel(gmailId, path);
  } catch (error) {
    ctx.transact(() =>
      ctx.store.run(
        `UPDATE labels SET display_name = ? WHERE id = ? AND display_name = ?`,
        before.display_name,
        before.id,
        path,
      ),
    );
    // 409: Gmail has another label of that name already (one of the owner's).
    if (error instanceof GoogleError && error.code === 'labels_patch_409') throw sortError('LABEL_EXISTS');
    throw gmailError(error);
  }
}

// ---- review ----------------------------------------------------------------------------------------------------------------

function pendingItem(ctx: ApiContext, name: string): { item: ReviewRow; decision: DecisionRow } {
  const item = ctx.store.review(idOf(name, 'reviewItems')) ?? notFound();
  if (item.state !== 'pending') throw sortError('ALREADY_RESOLVED');
  const decision = ctx.store.decision(item.message_id);
  if (decision === undefined) throw sortError('ALREADY_RESOLVED');
  return { item: canonicalReview(ctx.store, item), decision: canonicalDecision(ctx.store, decision) };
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

/** The ledger row of mailsort's standing label on a mail, if any. */
function standing(ctx: ApiContext, decision: DecisionRow): LedgerRow | undefined {
  if (decision.outcome !== 'applied' || decision.label_id === null) return undefined;
  const row = ctx.store.one<LedgerRow>(
    `SELECT * FROM ledger WHERE message_id = ? AND (label_id = ? OR label_id IN (SELECT source_id FROM label_aliases WHERE target_id = ?))
    AND state = 'applied' AND superseded = 0 ORDER BY create_time DESC LIMIT 1`,
    decision.message_id,
    decision.label_id,
    decision.label_id,
  );
  if (row === undefined) return undefined;
  const effective = effectiveLedgerRow(ctx.store, row);
  return effective.superseded === 1 ? undefined : effective;
}

/** A legacy review item remains readable; priority corrections never teach trusted domains. */
function reviewOut(ctx: ApiContext, row: ReviewRow): ReturnType<typeof reviewMessage> {
  return reviewMessage(canonicalReview(ctx.store, row));
}

/**
 * Records the owner's choice and what it teaches: the verdict (and its example), and for a trust label the mail's
 * teachable From domain (authenticated, not a shared mailbox provider's, not suspicious; teachable) as one of the
 * label's trusted domains, an exact entry. Answers the ledger rows to run: the Gmail writes the choice implies (live
 * mode only).
 */
function choose(ctx: ApiContext, item: ReviewRow, decision: DecisionRow, chosen: string | null): string[] {
  const { store } = ctx;
  setVerdict(store, decision, chosen, 'review', ctx.now);
  // An automatic write still waiting for Gmail never goes out over the owner's other choice, in any mode.
  if (chosen !== decision.label_id) cancelAutomatic(store, decision.message_id);
  // setVerdict resolves the item through pendingReviewOf; this item is the one asked about.
  store.run(
    `UPDATE review SET state = ?, resolved_label = ?, resolve_time = ? WHERE id = ?`,
    item.suggested_label === chosen ? 'confirmed' : 'corrected',
    chosen,
    ctx.now,
    item.id,
  );
  if (!ownerWritesAllowed(ctx)) return [];
  const ids: string[] = [];
  const current = standing(ctx, decision);
  if (current !== undefined && current.label_id !== chosen) {
    intendUndo(store, current);
    ids.push(current.id);
  }
  if (chosen !== null && (current === undefined || current.label_id !== chosen)) {
    const label = store.label(chosen);
    // As in the pipeline: a label missing from Gmail, or whose name is taken there, writes nothing.
    if (label !== undefined && label.gmail_state !== 'missing' && label.gmail_name_taken !== 1) {
      // The decision keeps its own label and outcome (the report is about the decision); the ledger row is the owner's.
      // As in the pipeline, the mail is archived unless the label's 归档 is off (keep_in_inbox).
      ids.push(
        intend(
          store,
          { messageId: decision.message_id, label, archive: label.keep_in_inbox !== 1, origin: 'owner' },
          ctx.now,
        ),
      );
    }
  }
  return ids;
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
          labels: result.completed ? labelsOut(ctx.store, ctx.store.labels()) : [],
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
        labels: labelsOut(ctx.store, page),
        nextPageToken: rows.length > size && last !== undefined ? encodePageToken(last.seq, {}) : '',
      }),
    );
  },

  getLabel(request, ctx) {
    return Promise.resolve(labelOut(ctx, existingLabel(ctx, ctx.store.canonicalLabelId(idOf(request.name, 'labels')))));
  },

  async createLabel(request, ctx) {
    const label = request.label ?? bad('label is required');
    const displayName = checkDisplayName(ctx, label.displayName);
    // Without an ID, derive one from the English name: meaningful in URLs and stable.
    // A deleted label's ID is never given again (Store.takenLabelIds): its history still names it.
    const id =
      request.labelId !== '' ? request.labelId : (labelIdFor(displayName, ctx.store.takenLabelIds()) ?? shortId('l'));
    if (!LABEL_ID_PATTERN.test(id) || id === NONE) throw sortError('INVALID_LABEL');
    const description = checkDescription(label.description);
    const created = once(ctx, request.requestId, RPC.createLabel, `labels/${id}`, () => {
      const { store } = ctx;
      if (
        store.takenLabelIds().has(id) ||
        store.one(`SELECT 1 AS x FROM labels WHERE display_name = ?`, displayName) !== undefined
      )
        throw sortError('LABEL_EXISTS');
      if (
        store.count(`SELECT count(*) AS n FROM labels WHERE id NOT IN (SELECT source_id FROM label_aliases)`) >=
        LABELS_MAX
      )
        throw sortError('LIMIT_REACHED');
      const seq = (store.one<{ seq: number | null }>(`SELECT max(seq) AS seq FROM labels`)?.seq ?? 0) + 1;
      store.run(
        `INSERT INTO labels (id, seq, display_name, description, enabled, trust, gmail_state, desc_version, create_time, update_time, etag, keep_in_inbox, sensitive)
         VALUES (?, ?, ?, ?, ?, ?, 'pending', 1, ?, ?, ?, ?, ?)`,
        id,
        seq,
        displayName,
        description,
        label.enabled ? 1 : 0,
        label.trustImplying ? 1 : 0,
        ctx.now,
        ctx.now,
        newEtag(ctx.now),
        label.keepInInbox ? 1 : 0,
        label.sensitive ? 1 : 0,
      );
      return labelOut(ctx, existingLabel(ctx, id));
    });
    // In live mode with a write grant the label is created in Gmail at once; otherwise before its first write. Never
    // over a Gmail label of its path: it then stays pending, its name taken (writes.ts ensureGmailLabel).
    const row = ctx.store.label(id);
    if (row !== undefined && row.gmail_state === 'pending' && ownerWritesAllowed(ctx)) {
      const client = await ctx.gmail();
      if (client !== 'not_configured' && client !== 'stopped') {
        try {
          await ensureGmailLabel(writeContext(ctx, client), row);
          return labelOut(ctx, existingLabel(ctx, id));
        } catch {
          // Stays pending; the first write that needs it tries again.
        }
      }
    }
    return created;
  },

  async updateLabel(request, ctx) {
    const id = idOf(request.label?.name ?? '', 'labels');
    const paths = maskPaths(request.updateMask);
    const has = (field: string) => paths === '*' || paths.includes(field);
    const label = request.label ?? bad('label is required');
    return onceAsync(ctx, request.requestId, RPC.updateLabel, `labels/${id}`, async () => {
      const before = existingLabel(ctx, id);
      labelEtag(ctx, before, label.etag);
      const displayName = has('display_name') ? checkDisplayName(ctx, label.displayName, id) : before.display_name;
      const description = has('description') ? checkDescription(label.description) : before.description;
      if (displayName !== before.display_name) {
        if (
          ctx.store.one(`SELECT 1 AS x FROM labels WHERE display_name = ? AND id != ?`, displayName, id) !== undefined
        )
          throw sortError('LABEL_EXISTS');
        // A linked label is renamed in Gmail first: its name is how the owner sees it there.
        if (before.gmail_state === 'linked' && before.gmail_id !== null)
          await renameInGmail(ctx, before, before.gmail_id, displayName);
      }
      return ctx.transact(() => {
        const { store } = ctx;
        // A new path may be free in Gmail: the next write that needs the label looks again.
        if (displayName !== before.display_name)
          store.run(`UPDATE labels SET gmail_name_taken = 0, problem = '' WHERE id = ?`, id);
        store.run(
          `UPDATE labels SET display_name = ?, description = ?, enabled = ?, trust = ?, desc_version = desc_version + ?, update_time = ?, etag = ?, keep_in_inbox = ?,
             sensitive = ? WHERE id = ?`,
          displayName,
          description,
          (has('enabled') ? label.enabled : before.enabled === 1) ? 1 : 0,
          (has('trust_implying') ? label.trustImplying : before.trust === 1) ? 1 : 0,
          description !== before.description ? 1 : 0,
          ctx.now,
          newEtag(ctx.now),
          (has('keep_in_inbox') ? label.keepInInbox : before.keep_in_inbox === 1) ? 1 : 0,
          (has('sensitive') ? label.sensitive : before.sensitive === 1) ? 1 : 0,
          id,
        );
        // A label turned sensitive keeps no historical example: the ones it has go now, embeddings and all, so their
        // summaries do not outlive the 14 days of content.
        if (has('sensitive') && label.sensitive && before.sensitive === 0) deleteExamplesOfLabel(store, id);
        return labelOut(ctx, existingLabel(ctx, id));
      });
    });
  },

  deleteLabel(request, ctx) {
    const id = idOf(request.name, 'labels');
    return Promise.resolve(
      once(ctx, request.requestId, RPC.deleteLabel, `labels/${id}`, () => {
        const { store } = ctx;
        const row = existingLabel(ctx, id);
        if (request.etag !== '' && request.etag !== row.etag)
          throw sortError('ETAG_MISMATCH', [{ schema: LabelSchema, message: labelOut(ctx, row) }]);
        store.run(`DELETE FROM labels WHERE id = ?`, id);
        // Retired: decisions, review items, the ledger and the old flow counters keep naming it, so no new label may
        // take the ID and inherit that history (its report, its sender history).
        store.run(`INSERT OR REPLACE INTO retired_labels (id, retire_time) VALUES (?, ?)`, id, ctx.now);
        store.run(`DELETE FROM trusted_domains WHERE label_id = ?`, id);
        deleteExamplesOfLabel(store, id);
        // The Gmail label and its mails stay as they are. Its ledger entries can no longer be undone from here (the
        // label is not owned any more, so the guard would refuse): writes not made fail, undos not made stand.
        store.run(
          `UPDATE ledger SET state = 'failed', last_code = 'label_deleted' WHERE label_id = ? AND state = 'intended'`,
          id,
        );
        store.run(
          `UPDATE ledger SET state = 'applied', last_code = 'label_deleted' WHERE label_id = ? AND state = 'undo_intended'`,
          id,
        );
        return create(EmptySchema, {});
      }),
    );
  },

  async syncLabels(request, ctx) {
    return onceAsync(ctx, request.requestId, RPC.syncLabels, 'labels', async () => {
      const client = await gmailFor(ctx);
      let gmailLabels;
      try {
        gmailLabels = await client.labels();
      } catch (error) {
        throw gmailError(error);
      }
      return ctx.transact(() => {
        const counts = syncLabelRows(ctx.store, gmailLabels, ctx.now);
        return create(SyncLabelsResponseSchema, {
          labels: labelsOut(ctx.store, ctx.store.labels()),
          linkedCount: counts.linked,
          renamedCount: counts.renamed,
          missingCount: counts.missing,
        });
      });
    });
  },

  removeTrustedDomain(request, ctx) {
    const id = idOf(request.name, 'labels');
    return Promise.resolve(
      once(ctx, request.requestId, RPC.removeTrustedDomain, `labels/${id}`, () => {
        const { store } = ctx;
        const row = existingLabel(ctx, id);
        labelEtag(ctx, row, request.etag);
        if (store.run(`DELETE FROM trusted_domains WHERE label_id = ? AND domain = ?`, id, request.domain) === 0)
          notFound();
        store.touchLabel(id, ctx.now);
        return labelOut(ctx, existingLabel(ctx, id));
      }),
    );
  },

  // review

  listReviewItems(request, ctx) {
    const size = pageSize(request.pageSize, PAGE);
    const before = cursorOf(bad, request.pageToken, {}, stringCursor);
    // With each item, what its decision says of the sender (one read): the domain a trust label's answer would teach.
    type Row = ReviewRow & { dmarc: number | null; sender_domain: string | null; suspicious: number | null };
    const rows = ctx.store.all<Row>(
      `SELECT r.*, d.dmarc, d.sender_domain, d.suspicious FROM review r LEFT JOIN decisions d ON d.message_id = r.message_id
       WHERE r.state = 'pending' AND r.id < ? ORDER BY r.id DESC LIMIT ?`,
      before ?? '￿',
      size + 1,
    );
    const page = rows.slice(0, size);
    const last = page[page.length - 1];
    return Promise.resolve(
      create(ListReviewItemsResponseSchema, {
        reviewItems: page.map((row) => reviewMessage(canonicalReview(ctx.store, row))),
        nextPageToken: rows.length > size && last !== undefined ? encodePageToken(last.id, {}) : '',
      }),
    );
  },

  getReviewItem(request, ctx) {
    return Promise.resolve(reviewOut(ctx, ctx.store.review(idOf(request.name, 'reviewItems')) ?? notFound()));
  },

  async resolveReviewItem(request, ctx) {
    const id = idOf(request.name, 'reviewItems');
    const chosen = request.label === '' ? null : idOf(request.label, 'labels');
    let ids: string[] = [];
    const answer = once(ctx, request.requestId, RPC.resolveReviewItem, `reviewItems/${id}`, () => {
      const { item, decision } = pendingItem(ctx, request.name);
      if (chosen !== null) existingLabel(ctx, chosen);
      ids = choose(ctx, item, decision, chosen);
      return reviewOut(ctx, ctx.store.review(id) ?? notFound());
    });
    await flush(ctx, ids);
    return answer;
  },

  skipReviewItem(request, ctx) {
    const id = idOf(request.name, 'reviewItems');
    return Promise.resolve(
      once(ctx, request.requestId, RPC.skipReviewItem, `reviewItems/${id}`, () => {
        const { item } = pendingItem(ctx, request.name);
        ctx.store.run(`UPDATE review SET state = 'skipped', resolve_time = ? WHERE id = ?`, ctx.now, item.id);
        return reviewOut(ctx, ctx.store.review(id) ?? notFound());
      }),
    );
  },

  // examples

  listExamples(request, ctx) {
    const size = pageSize(request.pageSize, PAGE);
    const label = request.label === '' ? '' : ctx.store.canonicalLabelId(idOf(request.label, 'labels'));
    const before = cursorOf(bad, request.pageToken, { label }, stringCursor) ?? '￿';
    type Row = {
      id: string;
      label_id: string;
      summary: string;
      origin: 'correction' | 'confirmation' | 'weak_accept';
      message_id: string | null;
      create_time: number;
      embedded: number;
    };
    const select = `SELECT id, label_id, summary, origin, message_id, create_time, embedding IS NOT NULL AS embedded FROM examples`;
    const rows =
      label === ''
        ? ctx.store.all<Row>(`${select} WHERE id < ? ORDER BY id DESC LIMIT ?`, before, size + 1)
        : ctx.store.all<Row>(
            `${select} WHERE label_id = ? AND id < ? ORDER BY id DESC LIMIT ?`,
            label,
            before,
            size + 1,
          );
    const page = rows.slice(0, size);
    const last = page[page.length - 1];
    return Promise.resolve(
      create(ListExamplesResponseSchema, {
        examples: page.map(exampleMessage),
        nextPageToken: rows.length > size && last !== undefined ? encodePageToken(last.id, { label }) : '',
      }),
    );
  },

  getExample(request, ctx) {
    const row = ctx.store.one<{
      id: string;
      label_id: string;
      summary: string;
      origin: 'correction' | 'confirmation' | 'weak_accept';
      message_id: string | null;
      create_time: number;
      embedded: number;
    }>(
      `SELECT id, label_id, summary, origin, message_id, create_time, embedding IS NOT NULL AS embedded FROM examples WHERE id = ?`,
      idOf(request.name, 'examples'),
    );
    return Promise.resolve(exampleMessage(row ?? notFound()));
  },

  deleteExample(request, ctx) {
    const id = idOf(request.name, 'examples');
    return Promise.resolve(
      once(ctx, request.requestId, RPC.deleteExample, `examples/${id}`, () => {
        if (!deleteExample(ctx.store, id)) notFound();
        return create(EmptySchema, {});
      }),
    );
  },

  rebuildExampleEmbeddings() {
    return Promise.reject(sortError('MODEL_FEATURE_RETIRED'));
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

  getReplayEvaluation(request, ctx) {
    if (request.name !== 'replayEvaluation') notFound();
    const summary = replaySummary(ctx.store);
    return Promise.resolve(replayMessage(summary ?? notFound()));
  },

  startReplayEvaluation(request) {
    if (request.name !== 'replayEvaluation') notFound();
    return Promise.reject(sortError('MODEL_FEATURE_RETIRED'));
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

/**
 * BackupService (common.backup.v1), served beside MailsortUiService on /api/v1/backupStatus: the daily backup, its
 * second copy and the last restore into this store. RestoreBackup takes no request_id: repeating it while the restore
 * runs answers its progress, and a restore that succeeded leaves a store that holds rows (STORE_NOT_EMPTY).
 */
export const backupHandlers: ServiceHandlers<ShapeOf<typeof BackupService>, ApiContext> = {
  getBackupStatus(request, ctx) {
    if (request.name !== 'backupStatus') notFound();
    return Promise.resolve(backupStatusMessage(ctx));
  },

  async restoreBackup(request, ctx) {
    if (request.name !== 'backupStatus') notFound();
    const started = await startRestore(ctx.storage, ctx.backups, request.backup, ctx.now);
    if (!started.ok) throw sortError(RESTORE_REFUSALS[started.code].reason);
    await ctx.wake();
    return backupStatusMessage(ctx);
  },
};

/** MailsortState's backup status (GetBackupStatus, and RestoreBackup's answer). */
function backupStatusMessage(ctx: ApiContext): BackupStatus {
  const restore = restoreState(ctx.storage);
  const { backup, copy } = ctx.backup();
  const view = backupStatusView(backup, {
    restore: restore === undefined ? null : restoreView(restore, restoreProgress(restore)),
    ...(copy === null ? {} : { second_copy: secondCopyView(copy, copyStale(copy, ctx.now, BACKUP_STALE_MS)) }),
  });
  return fromWire(BackupStatusSchema, view).message;
}
