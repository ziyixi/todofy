/**
 * Bounded alarm pass: retain content, wait for priority setup, sync Gmail history, learn current priority feedback,
 * retry ledger writes, and classify each new message independently. P1 stays in Inbox, P2-P4 are archived.
 * The selected engine classifies a bounded batch in one request. Historical learning and replay remain readable.
 * Existing write gates and Gmail request limits apply to every step.
 */
import { ClassificationError, classifyEmails, type ClassificationBatchResult } from './classification-model.ts';
import type { ClassificationEmail as ClaudeEmail, ClassificationItem as ClaudeItem } from './classification-result.ts';
import { readClassificationPrompt } from './classification-prompt.ts';
import { comparisonModel, recordComparison } from './comparison.ts';
import { modelRouterBinding, modeCeiling, type Env, type ModeName } from './env.ts';
import { applyFeedback } from './feedback.ts';
import { dmarcAligned, securitySender } from './dmarc.ts';
import { countFlow, skipOutcome, stageOf } from './flow.ts';
import {
  GmailRefused,
  GoogleError,
  isMessageId,
  type AccessToken,
  type GmailClient,
  type HistoryPage,
  type HistoryRecord,
} from './gmail.ts';
import { features, mask, senderHash, summaryOf, type Features } from './mask.ts';
import {
  ALARM_BACKLOG_MS,
  ALARM_IDLE_MS,
  ALARM_SUBREQUESTS,
  BAD_ANSWER_ATTEMPTS_MAX,
  CONFIGURATION_RETRY_MS,
  DAILY_DECISION_LIMIT,
  DAY,
  DRAIN_MAX,
  HISTORY_PAGE_SIZE,
  HISTORY_PAGES_MAX,
  MINUTE,
  MAIL_ATTEMPTS_MAX,
  MAIL_SUBREQUESTS,
  MODEL_DEFER_BASE_MS,
  MODEL_DEFER_MAX_MS,
  QUOTA_WAIT_MS,
  RECENT_CLASSIFICATION_AGE_MS,
  RESYNC_MAX,
  SPAM_RESCUE_MAX,
  RETRY_BASE_MS,
  RETRY_MAX_MS,
  EXAMPLE_SUMMARY_CHARS,
} from './limits.ts';
import { readMessage, type ReadMessage } from './mime.ts';
import { clearModelError, recordModelError } from './model-error.ts';
import { P1_ID, PRIORITY_IDS, priorityGmailIds, priorityStartedAt } from './priority.ts';
import { Budget, noteGoogleError, noteTokenOk, openSession, writeScope } from './session.ts';
import {
  adoptClassificationInterval,
  effectiveMode,
  readSettings,
  type ClassificationProviderName,
  type SettingsValue,
} from './settings.ts';
import { CLAUDE_MONTHLY_LIMIT_MICROS, utcDay, type Store } from './store.ts';
import { finishUnread, isUnreadPending, scanUnread } from './unread.ts';
import { executeWrites, intend, type WriteContext, type WriteGate } from './writes.ts';

/**
 * Labels Gmail puts on mail that is not the owner's incoming mail: never decided. Spam is decided only as the spam
 * rescue listed it (recent, out of the Inbox), never from history.
 */
const SKIP_LABELS = new Set(['SENT', 'DRAFT', 'TRASH', 'CHAT']);

export interface PassDeps {
  readonly store: Store;
  readonly env: Env;
  readonly fetch: typeof fetch;
  readonly now: () => number;
  readonly transact: <T>(fn: () => T) => T;
  /** The access token cached by the object between passes, and where to put a new one. */
  readonly token: AccessToken | null;
  readonly saveToken: (token: AccessToken | null) => void;
}

export interface PassResult {
  readonly next: number;
  readonly mode: ModeName;
  readonly synced: number;
  readonly decided: number;
  readonly applied: number;
  readonly deferred: number;
  readonly code: string;
}

/** The start of the next UTC day. */
export function nextUtcMidnight(now: number): number {
  return Math.floor(now / DAY) * DAY + DAY;
}

/** The first instant of the next UTC calendar month. */
export function nextUtcMonth(now: number): number {
  const date = new Date(now);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1);
}

/** One model request: when it went, the mail as sent and the prompt. */
interface Batch {
  readonly at: number;
  readonly emails: readonly ClaudeEmail[];
  readonly prompt: { readonly baseText: string; readonly personalRules: string };
}

/**
 * The comparison run (comparison.ts): the same batch, prompt and effort to the comparison model, only to count how its
 * answer compares. It never throws: whatever happens, the selected model's answer labels the mail as before. Its cost
 * counts toward the Claude month like any request; a failure counts its mail as failed comparisons.
 */
async function compareBatch(pass: Pass, batch: Batch, model: string, primary: readonly ClaudeItem[]): Promise<void> {
  const { store, transact } = pass.ctx;
  let other: readonly ClaudeItem[] | null = null;
  let usage: Parameters<Store['addClaudeUsage']>[1] | undefined;
  try {
    const answer = await classifyEmails(
      modelRouterBinding(pass.deps.env),
      'claude',
      batch.emails,
      { basePrompt: batch.prompt.baseText, personalRules: batch.prompt.personalRules },
      { ...pass.settings, classificationModel: model },
    );
    other = answer.items;
    usage = answer.usage;
  } catch (error) {
    if (error instanceof ClassificationError) usage = error.usage;
  }
  try {
    transact(() => {
      if (usage !== undefined) store.addClaudeUsage(utcDay(batch.at), usage);
      recordComparison(store, batch.at, model, primary, other);
    });
  } catch {
    console.log(JSON.stringify({ event: 'comparison', outcome: 'exception' }));
  }
}

function deferModel(store: Store, until: number, now: number, transact: PassDeps['transact']): number {
  return transact(() => {
    const first = store.count(`SELECT count(*) AS n FROM pending WHERE not_before < ? AND deferred = 0`, until);
    const total = store.count(`SELECT count(*) AS n FROM pending WHERE not_before < ?`, until);
    store.run(`UPDATE pending SET deferred = ? WHERE not_before < ? AND deferred = 0`, now, until);
    countFlow(store, now, { stage: 'deferred', outcome: 'deferred' }, first);
    store.setMeta('next_model_at', String(until));
    store.run(`UPDATE pending SET not_before = ? WHERE not_before < ?`, until, until);
    return total;
  });
}

// ---- sync -------------------------------------------------------------------------------------------------------------

/** Reads history pages into `pending` and `feedback`; answers how many mails it queued. */
async function sync(
  store: Store,
  gmail: GmailClient,
  budget: Budget,
  now: () => number,
  transact: <T>(fn: () => T) => T,
): Promise<{ queued: number; more: boolean }> {
  const cursor = store.getMeta('history_cursor');
  if (cursor === null) {
    // Start incremental history here; the bounded recent listing covers mail already present.
    const id = await gmail.currentHistoryId();
    transact(() => {
      store.setMeta('history_cursor', id);
      store.setMeta('last_sync_at', String(now()));
      // Retained legacy install metadata; automatic intake uses the recent-mail window. A restored store (restore.ts)
      // starts history again here and keeps its own.
      if (store.getMeta('installed_at') === null) store.setMeta('installed_at', String(now()));
    });
    return { queued: 0, more: false };
  }
  const start = cursor;
  let token: string | null = null;
  let queued = 0;
  for (let page = 0; page < HISTORY_PAGES_MAX; page++) {
    if (!budget.has(MAIL_SUBREQUESTS)) return { queued, more: true };
    let answer: HistoryPage;
    try {
      answer = await gmail.history(start, token, HISTORY_PAGE_SIZE);
    } catch (error) {
      if (error instanceof GoogleError && error.kind === 'not_found')
        return { queued: queued + (await resync(store, gmail, now, transact)), more: false };
      throw error;
    }
    const owned = store.ownedGmailIds();
    const records = answer.history ?? [];
    const last = records[records.length - 1]?.id;
    transact(() => {
      for (const record of records) {
        queued += recordHistory(store, record, owned, now);
      }
      const done = answer.nextPageToken === undefined;
      // A finished read moves to the mailbox's historyId; an unfinished one to its last record (repeats are harmless).
      const next = done ? (answer.historyId ?? last ?? start) : (last ?? start);
      store.setMeta('history_cursor', next);
      if (done) store.setMeta('last_sync_at', String(now()));
    });
    if (answer.nextPageToken === undefined) return { queued, more: false };
    token = answer.nextPageToken;
  }
  return { queued, more: true };
}

/**
 * One history record: the Inbox mail it added is queued, and the owned labels it added to or removed from decided mail
 * are kept as feedback (feedback.ts). Answers how many mails it queued. Run inside a transaction.
 */
function recordHistory(store: Store, record: HistoryRecord, owned: ReadonlySet<string>, now: () => number): number {
  let queued = 0;
  for (const added of record.messagesAdded ?? []) {
    const labels = added.message.labelIds ?? [];
    // An ID the guard would refuse can never be read: never queued (it would wait at the head forever).
    if (
      isMessageId(added.message.id) &&
      labels.includes('INBOX') &&
      !labels.includes('SPAM') &&
      !labels.some((label) => SKIP_LABELS.has(label))
    ) {
      store.enqueue(added.message.id, now());
      queued++;
    }
  }
  const seq = Number(record.id);
  for (const [change, list] of [
    ['added', record.labelsAdded ?? []],
    ['removed', record.labelsRemoved ?? []],
  ] as const) {
    for (const item of list) {
      for (const label of item.labelIds) {
        if (!owned.has(label) || store.decision(item.message.id) === undefined) continue;
        store.run(
          `INSERT OR IGNORE INTO feedback (key, message_id, change, gmail_label_id, seq) VALUES (?, ?, ?, ?, ?)`,
          `${record.id}:${item.message.id}:${change}:${label}`,
          item.message.id,
          change,
          label,
          Number.isFinite(seq) ? seq : 0,
        );
      }
    }
  }
  return queued;
}

/** A recent Inbox listing recovers old non-model eligibility skips; other decisions, model failures included, stay frozen. Transactional. */
function enqueueRecent(store: Store, ids: readonly string[], now: number): void {
  for (const id of ids) {
    const prior = store.decision(id);
    if (
      prior?.outcome === 'skipped' &&
      prior.decider === 'skip' &&
      ['not_inbox', 'before_install'].includes(prior.unsure_reason) &&
      prior.label_id === null
    ) {
      countFlow(store, prior.decided_at, { stage: 'skipped', outcome: skipOutcome(prior.unsure_reason) }, -1);
      store.run(`DELETE FROM decisions WHERE message_id = ?`, id);
    }
    store.enqueue(id, now);
  }
}

/**
 * After a lost cursor: a fresh cursor, then the inbox's mails of the last two days (deduplicated). The cursor is read
 * first, so a mail that arrives between the two reads is in the list, after the cursor, or both (the pending key and
 * enqueue's check of decisions drop the repeat); read the other way round it would be in neither.
 */
async function resync(
  store: Store,
  gmail: GmailClient,
  now: () => number,
  transact: <T>(fn: () => T) => T,
): Promise<number> {
  const id = await gmail.currentHistoryId();
  const ids = await gmail.recentInbox(RESYNC_MAX);
  transact(() => {
    enqueueRecent(store, ids, now());
    store.setMeta('history_cursor', id);
    store.setMeta('last_sync_at', String(now()));
    store.pushError('history_resync');
  });
  return ids.length;
}

// ---- one mail -----------------------------------------------------------------------------------------------------------

interface MailContext {
  readonly store: Store;
  readonly gmail: GmailClient;
  readonly budget: Budget;
  readonly now: () => number;
  readonly transact: <T>(fn: () => T) => T;
  /** The deployment's MODE ceiling (the mode in force is read again before each write). */
  readonly ceiling: ModeName;
  readonly gate: WriteGate;
  /** Writes this pass let through its gate (the run cap), and the ones Gmail applied. */
  readonly counter: { runWrites: number; applied: number };
  /** The engine the owner chose for this pass. */
  readonly provider: ClassificationProviderName;
}

/** `later` leaves mail pending; `stop` persists later Claude results without more Gmail writes. */
type MailOutcome = 'decided' | 'skipped' | 'gone' | 'later' | 'stop';

/** Puts a pending mail back with one more attempt and its backoff. Run inside a transaction. */
function postpone(store: Store, messageId: string, attempts: number, now: number): void {
  store.run(
    `UPDATE pending SET attempts = ?, not_before = ? WHERE message_id = ?`,
    attempts + 1,
    now + retryDelay(attempts + 1),
    messageId,
  );
}

/** Auto writes may go out now: live in force (the owner's mode under the ceiling) and a write grant. */
export function writesLive(store: Store, ceiling: ModeName): boolean {
  return effectiveMode(readSettings(store), ceiling) === 'live' && writeScope(store);
}

/**
 * The alarm's gate (writes.ts WriteGate), asked right before each `intended` row goes to Gmail, whether the row is
 * this pass's or a retry of an earlier one. Every row needs live in force and a write grant. An auto row also needs
 * its label enabled and stays within the caps:
 * reaching the daily or run cap keeps its intent waiting for a later eligible pass. An owner's row (a review choice whose first try failed) is not capped.
 */
export function alarmGate(
  store: Store,
  ceiling: ModeName,
  counter: { runWrites: number },
  now: () => number,
): WriteGate {
  return (row, label, peek = false) => {
    const unread = store.one(`SELECT 1 AS x FROM unread_batch WHERE ledger_id = ?`, row.id) !== undefined;
    if (unread) {
      const settings = readSettings(store);
      const full = store.usage(utcDay(now())).applied >= settings.dailyWriteLimit;
      if (!writesLive(store, ceiling) || full || counter.runWrites >= settings.runWriteLimit) return 'wait';
    }
    if (!writesLive(store, ceiling)) return 'mode_changed';
    if (row.origin === 'owner') return null;
    if (label.enabled !== 1) return 'label_disabled';
    const settings = readSettings(store);
    const at = now();
    if (store.usage(utcDay(at)).applied >= settings.dailyWriteLimit || counter.runWrites >= settings.runWriteLimit)
      return 'wait';
    if (!peek) counter.runWrites++;
    return null;
  };
}

/**
 * A failed read of one pending mail. Rate and auth are Google's state, not the mail's: the pass stops and the mail
 * keeps its place. Anything else is the mail's own problem and must never hold up the mail behind it (the queue is
 * read oldest first): an answer that will not change (refused by the guard, malformed, too large even as metadata)
 * skips it at once; a 403 or an unavailable Gmail puts it back with a backoff, and skips it after MAIL_ATTEMPTS_MAX
 * tries. Unavailable still stops the pass, since Gmail may be down for every mail.
 */
function readFailed(ctx: MailContext, messageId: string, attempts: number, error: unknown): MailOutcome {
  const { store } = ctx;
  const now = ctx.now();
  if (error instanceof GoogleError && error.kind === 'not_found') {
    ctx.transact(() => {
      finishPending(store, messageId);
    });
    return 'gone';
  }
  if (error instanceof GoogleError && (error.kind === 'rate' || error.kind === 'auth')) throw error;
  const code =
    error instanceof GoogleError
      ? error.code
      : error instanceof GmailRefused
        ? 'gmail_guard_refused'
        : 'message_unexpected';
  const final =
    error instanceof GmailRefused ||
    (error instanceof GoogleError && (error.kind === 'bad_answer' || error.kind === 'too_large'));
  ctx.transact(() => {
    store.pushError(code);
    if (final || attempts + 1 >= MAIL_ATTEMPTS_MAX)
      recordSkip(store, { id: messageId, threadId: messageId, receivedAt: 0 }, now, 'unreadable');
    else postpone(store, messageId, attempts, now);
  });
  if (error instanceof GoogleError && error.kind === 'unavailable') throw error;
  return 'skipped';
}

/**
 * Takes a mail off the queue. A mail deferred for the budget was counted as waiting (延后) on the day of its first
 * deferral; it leaves that count now, in the transaction that counts where it went (a decision or a skip), so every
 * mail is in the flow exactly once. Run inside a transaction.
 */
function finishPending(store: Store, messageId: string, unreadState: 'skipped' | 'failed' = 'skipped'): void {
  const deferredAt =
    store.one<{ deferred: number }>(`SELECT deferred FROM pending WHERE message_id = ?`, messageId)?.deferred ?? 0;
  if (deferredAt > 0) countFlow(store, deferredAt, { stage: 'deferred', outcome: 'deferred' }, -1);
  store.run(`DELETE FROM pending WHERE message_id = ?`, messageId);
  finishUnread(store, messageId, unreadState);
}

/** A skipped mail as its decision records it. */
type SkippedMail = Pick<ReadMessage, 'id' | 'threadId' | 'receivedAt'>;

/** Records a skipped mail (and counts it once in the flow). Run inside a transaction. */
function recordSkip(store: Store, mail: SkippedMail, now: number, reason: string): void {
  const recorded = store.run(
    `INSERT OR IGNORE INTO decisions (message_id, thread_id, received_at, decided_at, outcome, decider, unsure_reason, content_cleared) VALUES (?, ?, ?, ?, 'skipped', 'skip', ?, 1)`,
    mail.id,
    mail.threadId,
    mail.receivedAt,
    now,
    reason,
  );
  if (recorded > 0) countFlow(store, now, { stage: 'skipped', outcome: skipOutcome(reason) });
  finishPending(store, mail.id, reason === 'unreadable' ? 'failed' : 'skipped');
}

/** Records a skipped mail in its own transaction; answers `skipped`. */
function skip(ctx: MailContext, mail: SkippedMail, now: number, reason: string): MailOutcome {
  ctx.transact(() => {
    recordSkip(ctx.store, mail, now, reason);
  });
  return 'skipped';
}

/** `authenticated`: DMARC passed aligned with the From domain in Gmail's own header (dmarc.ts). */
interface Gathered {
  readonly features: Features;
  readonly senderHash: string;
  readonly summary: string;
  readonly authenticated: boolean;
}

async function gather(read: ReadMessage): Promise<Gathered> {
  const masked = await features(read);
  return {
    features: masked,
    senderHash: await senderHash(masked.senderAddress),
    summary: summaryOf(masked, EXAMPLE_SUMMARY_CHARS),
    authenticated: dmarcAligned(read.headers.authenticationResults, masked.senderDomain),
  };
}

function retryDelay(attempts: number): number {
  return Math.min(RETRY_BASE_MS * 2 ** Math.max(0, attempts - 1), RETRY_MAX_MS);
}

/** `spam`: the mail is in Spam (spam rescue); only P1-P3 of an authenticated sender take it out. */
interface PreparedMail {
  readonly read: ReadMessage;
  readonly gathered: Awaited<ReturnType<typeof gather>>;
  readonly unread: boolean;
  readonly attempts: number;
  readonly spam: boolean;
}

async function prepareMail(
  ctx: MailContext,
  messageId: string,
  attempts: number,
  addedAt: number,
): Promise<PreparedMail | MailOutcome> {
  const { store, gmail } = ctx;
  const unread = isUnreadPending(store, messageId);
  if (unread && !writesLive(store, ctx.ceiling)) {
    // A paused explicit batch must retain its members without reading their contents.
    ctx.transact(() =>
      store.run(`UPDATE pending SET not_before = ? WHERE message_id = ?`, ctx.now() + ALARM_IDLE_MS, messageId),
    );
    return 'later';
  }
  let read;
  try {
    const { message, metadataOnly } = await gmail.message(messageId);
    read = readMessage(message, metadataOnly);
  } catch (error) {
    return readFailed(ctx, messageId, attempts, error);
  }
  const now = ctx.now();
  if (read === null) return skip(ctx, { id: messageId, threadId: messageId, receivedAt: 0 }, now, 'unreadable');
  // Spam is a candidate only out of the Inbox and outside an explicit unread batch (which never lists it).
  const spam = read.labelIds.includes('SPAM');
  const inPlace = unread ? read.labelIds.includes('UNREAD') && !spam : read.labelIds.includes('INBOX') !== spam;
  if (!inPlace || read.labelIds.some((label) => SKIP_LABELS.has(label))) return skip(ctx, read, now, 'not_inbox');
  const priorityIds = priorityGmailIds(store);
  if (read.labelIds.some((id) => priorityIds.has(id))) {
    ctx.transact(() => {
      finishPending(store, messageId);
    });
    return 'skipped';
  }
  // Normal intake stays recent. Its frozen enqueue time lets accepted mail survive provider/quota waits.
  if (!unread && (!Number.isFinite(read.receivedAt) || read.receivedAt <= 0))
    return skip(ctx, { id: read.id, threadId: read.threadId, receivedAt: 0 }, now, 'unreadable');
  if (!unread && read.receivedAt < addedAt - RECENT_CLASSIFICATION_AGE_MS)
    return skip(ctx, read, now, 'outside_recent_window');
  // Ineligible mail can leave the batch even when a cap is reached.
  const wait = capWait(ctx, unread);
  if (wait !== null) {
    ctx.transact(() => store.run(`UPDATE pending SET not_before = ? WHERE message_id = ?`, wait, messageId));
    return 'later';
  }

  return { read, gathered: await gather(read), unread, attempts, spam };
}

/**
 * When an eligible mail must wait for a cap, else null: the next UTC day once today's decisions reach
 * DAILY_DECISION_LIMIT (in every mode, shadow included) or, while writes are live or for an explicit unread batch,
 * once today's Gmail writes reach the owner's daily limit; the next idle alarm once this run's writes reach its limit.
 */
function capWait(ctx: MailContext, unread: boolean): number | null {
  const { store } = ctx;
  const at = ctx.now();
  const usage = store.usage(utcDay(at));
  if (usage.decided >= DAILY_DECISION_LIMIT) return nextUtcMidnight(at);
  if (!unread && !writesLive(store, ctx.ceiling)) return null;
  const settings = readSettings(store);
  if (usage.applied >= settings.dailyWriteLimit) return nextUtcMidnight(at);
  return ctx.counter.runWrites >= settings.runWriteLimit ? at + ALARM_IDLE_MS : null;
}

async function applyClassification(
  ctx: MailContext,
  prepared: PreparedMail,
  result: ClaudeItem,
  model: string,
  writeNow = true,
): Promise<MailOutcome> {
  const { store, provider } = ctx;
  const { read, gathered: g, unread, spam } = prepared;
  const now = ctx.now();
  const labelId = result.bucket.toLowerCase();
  // Spam rescue: P4 (and real junk, which the model puts there) stays in Spam, recorded and never written; so does mail
  // whose From domain did not pass aligned DMARC, whatever its bucket.
  const keptInSpam = spam && (result.bucket === 'P4' || !g.authenticated);
  // The outcome: a confident label is written to Gmail while live is in force with a write grant (the caps are the
  // gate's, right before the write: a write it refuses stays recorded, like any failed write), else only recorded.
  const labels = store.labels();
  const label = labels.find((item) => item.id === labelId);
  // A label missing from Gmail, or whose path names a Gmail label not its own, writes nothing until the owner acts.
  const apply =
    !keptInSpam &&
    label !== undefined &&
    label.gmail_state !== 'missing' &&
    label.gmail_name_taken !== 1 &&
    writesLive(store, ctx.ceiling);
  // Fixed cadence: P1 remains visible in Inbox, P2-P4 are archived, except an authenticated account-security sender's
  // mail (dmarc.ts SECURITY_SENDERS), which its label only keeps in the Inbox.
  const archive = label?.id !== P1_ID && !(g.authenticated && securitySender(g.features.senderAddress));
  const intent: { id: string | null } = { id: null };
  ctx.transact(() => {
    // Only a validated P1-P4 result reaches a recorded decision.
    recordDecision(store, read, g, now, {
      outcome: apply ? 'applied' : 'suggested',
      label: labelId,
      decider: provider,
      model,
      reason: spam ? (keptInSpam ? 'spam_kept' : 'spam_rescued') : '',
      modelReason: mask(result.reason, 300),
    });
    store.addUsage(utcDay(now), 'decided', 1);
    countFlow(store, now, {
      stage: stageOf(provider),
      outcome: apply ? (archive ? 'archived' : 'kept_in_inbox') : 'suggested',
      label: labelId,
    });
    if (apply)
      intent.id = intend(store, { messageId: read.id, label, archive, origin: 'auto', labelIds: read.labelIds }, now);
    if (unread && intent.id !== null)
      store.run(`UPDATE unread_batch SET ledger_id = ? WHERE message_id = ?`, intent.id, read.id);
    finishPending(store, read.id, 'failed');
  });
  const ledgerId = intent.id;
  if (ledgerId !== null && writeNow) {
    // A write the gate refuses, or Gmail refuses for good, fails its row and stays recorded (writes.ts fail).
    const outcome = await executeWrites(writeContext(ctx), [ledgerId], 1);
    ctx.counter.applied += outcome.applied;
    if (outcome.stopped) return 'stop';
  }
  return 'decided';
}

interface Recorded {
  readonly outcome: 'applied' | 'suggested' | 'unsure';
  readonly label: string | null;
  readonly decider: ClassificationProviderName | 'none';
  readonly model: string;
  readonly reason: string;
  readonly modelReason?: string;
}

/** Masked decision content follows the existing 14-day retention; probabilities remain absent for Claude. */
function recordDecision(store: Store, read: ReadMessage, gathered: Gathered, now: number, result: Recorded): void {
  store.run(
    `INSERT OR REPLACE INTO decisions
    (message_id, thread_id, received_at, decided_at, outcome, label_id, top_label, decider, unsure_reason,
      model, model_reason, sender_hash, sender_domain, subject, sender, summary)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    read.id,
    read.threadId,
    read.receivedAt,
    now,
    result.outcome,
    result.label,
    result.label,
    result.decider,
    result.reason,
    result.model,
    result.modelReason ?? null,
    gathered.senderHash || null,
    gathered.features.senderDomain || null,
    gathered.features.subject,
    gathered.features.sender,
    gathered.summary,
  );
}

function writeContext(
  ctx: Pick<MailContext, 'store' | 'gmail' | 'budget' | 'now' | 'transact' | 'gate'>,
): WriteContext {
  return {
    store: ctx.store,
    gmail: ctx.gmail,
    budget: ctx.budget,
    now: ctx.now,
    transact: ctx.transact,
    gate: ctx.gate,
  };
}

// ---- daily work -------------------------------------------------------------------------------------------------------------

/**
 * The retention cleanup (store.ts prune), once per UTC day and in every mode: the 14 days of content hold even while
 * the mode is off, when nothing else runs. No Google call. Run inside a transaction.
 */
export function retain(store: Store, now: number): void {
  const day = utcDay(now);
  if (store.getMeta('pruned_day') === day) return;
  const limitedMonth = store.getMeta('claude_limited_month');
  if (store.getMeta('claude_error') === 'claude_spend_limit' && limitedMonth !== null && limitedMonth < day.slice(0, 7))
    store.deleteMeta('claude_error');
  store.prune(now);
  store.setMeta('pruned_day', day);
}

// ---- the pass --------------------------------------------------------------------------------------------------------------

/** What a pass did: the counts it answers, its code, and whether work is left for a quick next alarm. */
interface Tally {
  synced: number;
  decided: number;
  applied: number;
  deferred: number;
  code: string;
  backlog: boolean;
}

/** What the steps of one pass share. */
interface Pass {
  readonly deps: PassDeps;
  readonly ctx: MailContext;
  readonly settings: SettingsValue;
  readonly tally: Tally;
}

export async function runPass(deps: PassDeps): Promise<PassResult> {
  const { store, transact } = deps;
  const now = deps.now();
  const settings = transact(() => adoptClassificationInterval(store, now));
  const ceiling = modeCeiling(deps.env);
  const mode = effectiveMode(settings, ceiling);
  const idle = now + ALARM_IDLE_MS;
  transact(() => {
    store.setMeta('last_alarm_at', String(now));
    retain(store, now);
  });
  const quiet = { next: idle, mode, synced: 0, decided: 0, applied: 0, deferred: 0 };
  if (mode === 'off') return { ...quiet, code: 'off' };

  const budget = new Budget(ALARM_SUBREQUESTS);
  const session = await openSession({
    store,
    env: deps.env,
    fetch: deps.fetch,
    now: deps.now,
    budget,
    token: deps.token,
  });
  if ('reason' in session) return { ...quiet, code: session.reason };
  const counter = { runWrites: 0, applied: 0 };
  const ctx: MailContext = {
    store,
    gmail: session.client,
    budget,
    now: deps.now,
    transact,
    ceiling,
    gate: alarmGate(store, ceiling, counter, deps.now),
    counter,
    provider: settings.classificationProvider,
  };
  const tally: Tally = { synced: 0, decided: 0, applied: 0, deferred: 0, code: 'ok', backlog: false };
  try {
    await passSteps({ deps, ctx, settings, tally });
  } catch (error) {
    if (!(error instanceof Error && error.message === 'stopped')) {
      transact(() => noteGoogleError(store, error));
      tally.code = error instanceof GoogleError ? error.code : 'pass_error';
      if (error instanceof GoogleError && error.kind === 'auth') deps.saveToken(null);
    } else {
      tally.code = 'gmail_stopped';
    }
    tally.backlog = false;
  }
  const { backlog, ...counts } = tally;
  return { next: backlog ? deps.now() + ALARM_BACKLOG_MS : idle, mode, ...counts };
}

/**
 * The pass once its Gmail session is open: the token, the history sync, then (with the priorities set up and no unread
 * scan under way) the label feedback, the retries of earlier writes, the model's turn, and whether writes are left.
 */
async function passSteps(pass: Pass): Promise<void> {
  const { deps, ctx, tally } = pass;
  const { store, gmail, budget, transact } = ctx;
  const token = await gmail.ensureToken();
  deps.saveToken(token);
  transact(() => {
    noteTokenOk(store, token);
  });
  const read = await sync(store, gmail, budget, deps.now, transact);
  tally.synced = read.queued;
  tally.backlog ||= read.more;
  // Keep history registration running while the owner sets up priorities. Classification, feedback and ordinary
  // writes begin only after the four priority identities are ready (a state restored from before them, even one
  // holding an unfinished label consolidation, stops here: api.ts refuses that setup until the owner resolves it).
  if (priorityStartedAt(store) === 0 || [...PRIORITY_IDS].some((id) => store.label(id) === undefined)) {
    tally.code = 'priority_setup_required';
    return;
  }
  if (budget.has(1) && (await scanUnread(store, gmail, deps.now(), transact))) {
    tally.code = 'unread_scanning';
    tally.backlog = true;
    return;
  }

  const owned = new Map(
    store
      .labels()
      .filter((label) => PRIORITY_IDS.has(label.id))
      .flatMap((label) =>
        label.gmail_state === 'linked' && label.gmail_id !== null ? [[label.gmail_id, label.id] as const] : [],
      ),
  );
  transact(() => applyFeedback(store, owned, deps.now()));

  // Retries of writes an earlier pass left `intended` come before new decisions, through the same gate and counted
  // against the same run cap.
  const retried = await executeWrites(writeContext(ctx), null, 5);
  tally.applied += retried.applied;
  if (retried.stopped) throw new Error('stopped');

  const nextModelAt = Number(store.getMeta('next_model_at') ?? '0');
  const month = utcDay(deps.now()).slice(0, 7);
  const providerLimited = store.getMeta('claude_limited_month') === month;
  if (
    ctx.provider === 'claude' &&
    (providerLimited || store.claudeUsage(month).cost_micros >= CLAUDE_MONTHLY_LIMIT_MICROS)
  ) {
    tally.deferred = deferModel(store, nextUtcMonth(deps.now()), deps.now(), transact);
    tally.code = 'claude_spend_limit';
  } else if (deps.now() >= nextModelAt) await classifyDue(pass, month);
  tally.applied += ctx.counter.applied;

  if (store.count(`SELECT count(*) AS n FROM ledger WHERE state IN ('intended', 'undo_intended')`) > 0) {
    const current = readSettings(store);
    const canWrite =
      writesLive(store, ctx.ceiling) && store.usage(utcDay(deps.now())).applied < current.dailyWriteLimit;
    // Paused/capped batch intents remain persistent without making an idle Alarm busy every 30 seconds.
    if (canWrite || store.count(`SELECT count(*) AS n FROM ledger WHERE state = 'undo_intended'`) > 0)
      tally.backlog = true;
  }
}

/**
 * The model's turn: the recent Inbox (and, while writes are live, recent Spam) joins the queue unless an explicit unread
 * batch is pending, one batch of the due mail is classified, and the next turn is set.
 */
async function classifyDue(pass: Pass, month: string): Promise<void> {
  const { deps, ctx, tally } = pass;
  const { store, gmail, budget, transact } = ctx;
  const manualBatchPending =
    store.one(`SELECT 1 AS x FROM unread_batch b LEFT JOIN ledger l ON l.id = b.ledger_id
        WHERE b.state = 'pending' AND (b.ledger_id IS NULL OR l.state = 'intended') LIMIT 1`) !== undefined;
  if (!manualBatchPending && budget.has(MAIL_SUBREQUESTS + 2)) {
    const recent = await gmail.recentUnclassifiedInbox(RESYNC_MAX);
    transact(() => {
      enqueueRecent(store, recent, deps.now());
    });
  }
  // Spam rescue (owner 2026-12-07): recent Spam joins the same queue while writes are live, so a real mail Gmail
  // put there gets its priority. Decided mail is never listed again (enqueue skips it).
  if (!manualBatchPending && writesLive(store, ctx.ceiling) && budget.has(MAIL_SUBREQUESTS + 2)) {
    const spam = await gmail.recentSpam(SPAM_RESCUE_MAX);
    transact(() => {
      enqueueRecent(store, spam, deps.now());
    });
  }
  const prepared: PreparedMail[] = [];
  const due = store.due(deps.now(), DRAIN_MAX);
  // A mail that already failed goes alone, so one mail the model cannot answer never fails the mail beside it.
  const retry = due.find((item) => item.attempts > 0);
  for (const item of retry === undefined ? due : [retry]) {
    if (!budget.has(MAIL_SUBREQUESTS + 1)) break;
    const result = await prepareMail(ctx, item.message_id, item.attempts, item.added_at);
    if (typeof result !== 'string') prepared.push(result);
  }
  const hold = prepared.length > 0 ? await classifyBatch(pass, prepared, month) : null;
  // Keep draining accepted pending work. With none due, the configured normal interval begins; a mail waiting for its
  // own retry may bring the next turn forward but never puts it off, so mail that arrives meanwhile is not held up.
  const pending = store.count(`SELECT count(*) AS n FROM pending`);
  transact(() => {
    const at = deps.now();
    const interval = at + readSettings(store).classificationIntervalMinutes * MINUTE;
    const waiting = store.one<{ at: number | null }>('SELECT min(not_before) AS at FROM pending')?.at ?? interval;
    store.setMeta('next_model_at', String(hold ?? Math.max(at, Math.min(waiting, interval))));
  });
  if (pending > 0 && store.due(deps.now(), 1).length > 0 && tally.code === 'ok') tally.backlog = true;
}

/**
 * One model request for the prepared mail (and the comparison run, when one is set), then its answers applied; once
 * Gmail stops, the rest are only recorded. Answers when the model's next turn must wait for (modelFailed), else null.
 */
async function classifyBatch(pass: Pass, prepared: readonly PreparedMail[], month: string): Promise<number | null> {
  const { deps, ctx } = pass;
  const { store, budget, transact, provider } = ctx;
  const at = deps.now();
  const prompt = readClassificationPrompt(store);
  let answer: ClassificationBatchResult | null = null;
  let hold: number | null = null;
  try {
    budget.left--;
    const emails: ClaudeEmail[] = prepared.map(({ read, gathered: g, spam }) => ({
      id: read.id,
      subject: g.features.subject,
      sender: g.features.sender,
      received_at: new Date(read.receivedAt || at).toISOString(),
      evaluated_at: new Date(at).toISOString(),
      time_zone: 'America/Los_Angeles',
      body: Array.from(g.features.body).slice(0, 12000).join(''),
      body_truncated: read.bodyTruncated === true || Array.from(read.body).length > 12000,
      ...(spam ? { gmail_spam: true as const } : {}),
    }));
    const recorded = await classifyEmails(
      modelRouterBinding(deps.env),
      provider,
      emails,
      { basePrompt: prompt.baseText, personalRules: prompt.personalRules },
      pass.settings,
    );
    answer = recorded;
    transact(() => {
      if (provider === 'claude') {
        if (recorded.usage !== undefined) store.addClaudeUsage(utcDay(at), recorded.usage);
        store.setMeta('claude_last_request_at', String(at));
      }
      store.setMeta(`${provider}_last_success_at`, String(at));
      clearModelError(store, provider);
      store.deleteMeta('model_deferrals');
    });
    const compareWith = provider === 'claude' ? comparisonModel(deps.env.COMPARISON_MODEL) : '';
    if (compareWith !== '' && budget.has(1)) {
      budget.left--;
      await compareBatch(pass, { at, emails, prompt }, compareWith, recorded.items);
    }
  } catch (error) {
    hold = modelFailed(pass, prepared, error, at, month);
  }
  if (answer === null) return hold;
  let stopped = false;
  for (const item of answer.items) {
    const original = prepared.find((value) => value.read.id === item.id);
    if (original === undefined) continue;
    const outcome = await applyClassification(ctx, original, item, answer.model, !stopped);
    pass.tally.decided++;
    if (outcome === 'stop') {
      stopped = true;
      pass.tally.code = 'gmail_stopped';
    }
  }
  return hold;
}

/**
 * A model request that failed: its usage and code recorded, the mail charged or the model's turn deferred by the
 * failure's kind (Router error contract). Answers when the next turn must wait for (a configuration failure, or a
 * failure that defers the whole pass), else null.
 */
function modelFailed(
  pass: Pass,
  prepared: readonly PreparedMail[],
  error: unknown,
  at: number,
  month: string,
): number | null {
  const { ctx, tally } = pass;
  const { store, transact, provider } = ctx;
  const failure = error instanceof ClassificationError ? error : null;
  const errorCode = failure?.code ?? `${provider}_unexpected`;
  transact(() => {
    if (provider === 'claude' && failure?.usage !== undefined) {
      store.addClaudeUsage(utcDay(at), failure.usage);
      store.setMeta('claude_last_request_at', String(at));
    }
    store.pushError(errorCode);
    recordModelError(store, provider, errorCode, failure?.refusal, at);
    if (provider === 'claude' && failure?.spendLimited === true) store.setMeta('claude_limited_month', month);
    // Content and timeouts are charged to each mail; an unexpected local error too, with the ordinary cap.
    if (failure !== null && failure.kind !== 'content' && failure.kind !== 'timeout') return;
    for (const item of prepared) {
      if (item.attempts + 1 >= (failure?.kind === 'content' ? BAD_ANSWER_ATTEMPTS_MAX : MAIL_ATTEMPTS_MAX)) {
        recordDecision(store, item.read, item.gathered, at, {
          outcome: 'unsure',
          label: null,
          decider: 'none',
          model: '',
          reason: 'model_unavailable',
        });
        store.addUsage(utcDay(at), 'decided', 1);
        store.addUsage(utcDay(at), 'unsure', 1);
        countFlow(store, at, { stage: 'no_model', outcome: 'unsure' });
        finishPending(store, item.read.id, 'failed');
      } else postpone(store, item.read.id, item.attempts, at);
    }
  });
  tally.code = errorCode;
  if (provider === 'claude' && failure?.spendLimited === true) {
    const until = nextUtcMonth(at);
    tally.deferred = deferModel(store, until, at, transact);
    return until;
  }
  // A configuration fix comes from the owner: try hourly, or at once after a settings save (api.ts).
  if (failure?.kind === 'configuration') return at + CONFIGURATION_RETRY_MS;
  if (failure?.kind === 'infrastructure') {
    // An outage or capacity limit is nobody's mail: the whole pass waits, 5 minutes doubling to an hour.
    const deferrals = Number(store.getMeta('model_deferrals') ?? 0) + 1;
    const backoff = Math.min(MODEL_DEFER_BASE_MS * 2 ** (deferrals - 1), MODEL_DEFER_MAX_MS);
    transact(() => {
      store.setMeta('model_deferrals', String(deferrals));
    });
    const until = at + Math.max(failure.retryAfterMs, backoff, failure.quota ? QUOTA_WAIT_MS : 0);
    tally.deferred = deferModel(store, until, at, transact);
    return until;
  }
  return null;
}
