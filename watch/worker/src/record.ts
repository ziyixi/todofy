/**
 * What a check writes (../../docs/design.md §5, stage 8): the scheduling fields every outcome shares, a failure, and a
 * change recorded, confirmed or suppressed. pipeline.ts and judged-check.ts decide; everything here is one group of
 * synchronous writes, called inside their transactions.
 */
import { countDecision, countFailure } from './activity.ts';
import { rereadsInBrowser } from './block-read.ts';
import type { ReadConfig } from './config.ts';
import { contentSha, viewOf, type Content } from './content.ts';
import { confirmAt, nextCheckAt, nextUtcMidnight } from './etiquette.ts';
import { isJudged } from './evaluate-reads.ts';
import type { EvidencePair } from './evidence.ts';
import type { FailureCode } from './health.ts';
import { changeId, changeIdAt } from './ids.ts';
import type { ChangeJudge } from './judge.ts';
import {
  ALARM_ERROR_RETRY_MS,
  AUTO_PAUSE_AFTER_MS,
  BROKEN_AFTER_FAILURES,
  CONFIRM_DELAY,
  CONFIRM_WINDOW_DELAYS,
  DAY,
  MINUTE,
  TOLD_BY_FLOWS_FROM,
  URGENT_PER_DAY,
  URL_MIN_SPACING_MS,
} from './limits.ts';
import type { ObtainDeps } from './obtain.ts';
import { readsOf, withReads } from './reads.ts';
import { decodeSnapshot, encodeSnapshot } from './snapshot.ts';
import type { ChangeRow, SnapshotRow, WatchRow } from './store.ts';
import { keptDiff, NOTE_UNCONFIRMED, type Evaluation, type Reason } from './triggers.ts';

export interface CheckDeps extends ObtainDeps {
  /** Runs `fn` as one SQLite transaction (ctx.storage.transactionSync). */
  readonly transact: <T>(fn: () => T) => T;
  /** The AI judge (null in v1). */
  readonly judge: ChangeJudge | null;
  readonly evidenceStore?: R2Bucket | undefined;
}

export type CheckOutcome = 'missing' | 'deferred' | 'stale' | 'failed' | 'not_modified' | 'unchanged' | 'changed';

export interface Scheduling {
  /** When the check started. */
  readonly now: number;
  /** When its request to the watched URL started (null: none was sent). */
  readonly fetchedAt: number | null;
}

/** A check that reached its page: the watch as it stands, its settings, the check's times and the HTTP status. */
export interface Checked {
  readonly deps: CheckDeps;
  readonly row: WatchRow;
  readonly config: ReadConfig;
  readonly at: Scheduling;
  readonly status: number;
}

/** A check's text, read (stages 1 to 3). */
export interface TextRead extends Checked {
  /** The reading evidence this check saved (null: none). */
  readonly capture: EvidencePair | null;
  readonly content: Content;
  readonly sha: string;
  /** The watch fields every later outcome writes: the text seen, and the response's validators. */
  readonly seen: Partial<WatchRow>;
  /** What plain requests read before was not the watched block as the browser finds it now (block-read.ts). */
  readonly misread: boolean;
}

/** A check's text against the notified state, both as compared (without the owner's ignored lines). */
export interface Compared extends TextRead {
  readonly baselineRow: SnapshotRow;
  readonly baseline: Content;
  readonly baselineSha: string;
  readonly view: Content;
  readonly shaOfView: string;
  readonly shadow: boolean;
}

/** When a page that differs is read again, and whether that is the one read sooner than URL_MIN_SPACING_MS. */
export interface NextRead {
  readonly at: number;
  readonly reread: boolean;
}

/** How long after its detection a pending change is decided at the confirmation pace. */
export function confirmWindowMs(config: ReadConfig): number {
  const delay = (config.confirmDelayMinutes ?? CONFIRM_DELAY.defaultMinutes) * MINUTE;
  return CONFIRM_WINDOW_DELAYS * Math.max(delay, URL_MIN_SPACING_MS) + URL_MIN_SPACING_MS;
}

/**
 * The writes of a successful check that every outcome shares, with its next check (a pending change's confirmation
 * comes first).
 */
export function successFields(
  c: Checked,
  outcome: 'changed' | 'filtered' | 'unchanged' | 'not_modified',
  nextRead: NextRead | null = null,
): Partial<WatchRow> {
  const { row, at } = c;
  const paused = row.state === 'paused';
  const lastFetch = at.fetchedAt ?? row.last_fetch_at;
  let next: number | null = null;
  if (nextRead?.reread === true) next = nextRead.at;
  else if (nextRead !== null) next = Math.max(nextRead.at, (lastFetch ?? 0) + URL_MIN_SPACING_MS);
  else if (!paused) next = nextCheckAt(row.id, at.now, c.config.intervalMinutes, lastFetch);
  return {
    state: paused ? 'paused' : 'active',
    last_check_at: at.now,
    last_success_at: at.now,
    last_outcome: outcome,
    last_failure: null,
    last_http_status: c.status,
    failures: 0,
    failure_start: null,
    check_requested: 0,
    next_check_at: next,
    reread: nextRead?.reread === true ? 1 : 0,
    ...(at.fetchedAt !== null ? { last_fetch_at: at.fetchedAt } : {}),
  };
}

/** When a page that differs is read again: after the watch's delay; `again`: never sooner than the URL's 15 minutes. */
export function confirmRead(c: Checked, again = false): NextRead | null {
  const { confirmDelayMinutes } = c.config;
  if (confirmDelayMinutes === null) return null;
  const spacing = URL_MIN_SPACING_MS / MINUTE;
  const minutes = again ? Math.max(confirmDelayMinutes, spacing) : confirmDelayMinutes;
  return { at: confirmAt(c.row.id, c.at.fetchedAt ?? c.at.now, minutes), reread: minutes < spacing };
}

/** What a change is suppressed with when the browser shows that the watched block itself did not change, or is gone. */
export const MISREAD_SUMMARY = '页面改版了，要盯的那一块没变';
const LOST_SUMMARY = '页面改版了，找不到要盯的那一块';

/** The outcome of a check that failed; a block may only have to be read in another way (block-read.ts). */
export function failCheck(c: Checked, failure: FailureCode, retryAfter: number | null = null): CheckOutcome {
  if (rereadsInBrowser(c, failure)) return 'deferred';
  applyFailure(c, failure, retryAfter);
  return 'failed';
}

/**
 * Drops a pending change whose block is not on the page any more: what was read in its place is not known to be the
 * block's. The notified state stays and the text seen is forgotten, so the block found again is compared anew.
 */
function dropLost(c: Checked, pending: ChangeRow): void {
  const seen = { seen_sha: null, raw_sha: null, last_success_at: c.row.last_success_at };
  suppressIn(c, pending, seen, { ...reasonFields('FORMAT_ONLY'), summary: LOST_SUMMARY });
}

/** When a watch whose check failed is checked again; `windowOpen`: it has a pending change to confirm in time. */
function retryAt(c: Checked, failure: FailureCode, retryAfter: number | null, windowOpen: boolean): number {
  const { row, config, at } = c;
  const lastFetch = at.fetchedAt ?? row.last_fetch_at;
  const spaced = (lastFetch ?? 0) + URL_MIN_SPACING_MS;
  let next = nextCheckAt(row.id, at.now, config.intervalMinutes, lastFetch);
  // Within its window a pending change is retried at its confirmation pace, not the regular one.
  if (windowOpen && config.confirmDelayMinutes !== null)
    next = Math.min(next, Math.max(at.now + config.confirmDelayMinutes * MINUTE, spaced));
  // A bug must not become a fetch loop: the delay doubles with every failure in a row, up to the regular interval.
  if (failure === 'INTERNAL_ERROR')
    next = Math.min(next, Math.max(at.now + ALARM_ERROR_RETRY_MS * 2 ** Math.min(row.failures, 8), spaced));
  if (retryAfter !== null) next = Math.max(next, at.now + retryAfter);
  return failure === 'JS_QUOTA_EXHAUSTED' ? Math.max(next, nextUtcMidnight(at.now)) : next;
}

/** Applies a failed check: counts, BROKEN, the auto-pause, the next try, and a pending change past its window. */
export function applyFailure(c: Checked, failure: FailureCode, retryAfter: number | null): void {
  const { deps, row, config, at } = c;
  const failures = row.failures + 1;
  const start = row.failure_start ?? at.now;
  let state = row.state;
  let pauseReason = row.pause_reason;
  const events: ('watch_broken' | 'watch_paused')[] = [];
  // A host that puts requests off can make two failures last two weeks: the owner is told of the third at the latest.
  const broken = failures >= BROKEN_AFTER_FAILURES;
  if (broken && state !== 'paused' && at.now - start >= AUTO_PAUSE_AFTER_MS) {
    state = 'paused';
    pauseReason = 'broken_too_long';
    events.push('watch_paused');
  } else if (broken && state === 'active') {
    state = 'broken';
    events.push('watch_broken');
  }
  const pending = row.pending_change === null ? undefined : deps.store.change(row.id, row.pending_change);
  const lost = failure === 'BLOCK_LOST';
  const windowOpen = !lost && pending !== undefined && at.now <= pending.detect_time + confirmWindowMs(config);
  const next = state === 'paused' ? null : retryAt(c, failure, retryAfter, windowOpen);
  deps.transact(() => {
    if (lost && pending !== undefined) dropLost(c, pending);
    deps.store.updateWatch(row.id, {
      state,
      pause_reason: pauseReason,
      last_check_at: at.now,
      last_outcome: 'failed',
      last_failure: failure,
      // A lost block may have left another block's value in the previous read.
      ...(lost ? { seen_snapshot_id: row.baseline_id, seen_sha: null, raw_sha: null } : {}),
      last_http_status: c.status,
      failures,
      failure_start: start,
      check_requested: 0,
      next_check_at: next,
      reread: 0,
      ...(at.fetchedAt !== null ? { last_fetch_at: at.fetchedAt } : {}),
    });
    countFailure(deps.store, row.id, at.now, failures);
    const policy = config.notify === 'none' || start >= TOLD_BY_FLOWS_FROM ? 'none' : 'digest';
    for (const kind of events) deps.store.enqueue(kind, row.id, null, policy, at.now);
    // Past its window the change is decided as it was seen: the page showed it, and nothing refuted it.
    if (pending !== undefined && !windowOpen && !lost) decideAsSeen(c, pending, NOTE_UNCONFIRMED);
  });
}

/**
 * How a confirmed change is told: as the owner chose, but a page of any change or new items that reports for a third
 * time within a day waits for the daily digest instead of interrupting again. `none` once 自动化 tells it.
 */
function policyOf({ deps, row, config, at }: Omit<Checked, 'status'>): ReadConfig['notify'] {
  if (at.now >= TOLD_BY_FLOWS_FROM) return 'none';
  if (config.notify !== 'urgent' || !isJudged(config)) return config.notify;
  return deps.store.toldSince(row.id, changeIdAt(at.now - DAY), URGENT_PER_DAY) < URGENT_PER_DAY ? 'urgent' : 'digest';
}

/** Confirms a pending change as it was seen (no confirmation fetch could compare it), with `note` in its summary. */
export function decideAsSeen(c: Omit<Checked, 'status'>, pending: ChangeRow, note: string): void {
  const { deps, at } = c;
  const policy = policyOf(c);
  deps.store.updateChange(pending.id, {
    state: 'confirmed',
    resolve_time: at.now,
    summary: `${pending.summary}${note}`,
    before_snapshot_id: null,
  });
  deps.store.updateWatch(c.row.id, {
    pending_change: null,
    ...(pending.snapshot_id === null ? {} : { baseline_id: pending.snapshot_id }),
  });
  countDecision(deps.store, c.row.id, pending.detect_time, 'confirmed');
  deps.store.enqueue('change_confirmed', c.row.id, pending.id, policy, at.now);
}

/**
 * The stored form of a reason: `suppression` keeps the three codes its column has always allowed, `small_reason` says
 * more about a judged page's small change (real-change.ts), so an older Worker still reads the row.
 */
export function reasonFields(reason: Reason | null): Pick<ChangeRow, 'suppression' | 'small_reason'> {
  if (reason === 'SELF_CHANGING' || reason === 'WORDING_ONLY' || reason === 'FORMAT_ONLY')
    return { suppression: 'BELOW_THRESHOLD', small_reason: reason };
  return { suppression: reason, small_reason: null };
}

/** The fields of a change that come from its evaluation. */
export function evaluationFields(evaluation: Evaluation) {
  const kept = keptDiff(evaluation.diff);
  return {
    summary: evaluation.summary,
    added: evaluation.added,
    removed: evaluation.removed,
    diff: JSON.stringify(kept.lines),
    truncated: kept.truncated ? 1 : 0,
    previous_value: evaluation.previous,
    current_value: evaluation.current,
    before_context: JSON.stringify(evaluation.beforeContext),
    after_context: JSON.stringify(evaluation.afterContext),
    context_available: 1,
    context_truncated: evaluation.contextTruncated ? 1 : 0,
  };
}

/** A new change row (its fields from an evaluation, its reason when it did not fire). */
export function changeRow(
  row: WatchRow,
  now: number,
  evaluation: Evaluation,
  fields: Pick<ChangeRow, 'state' | 'shadow' | 'snapshot_id'>,
): ChangeRow {
  return {
    id: changeId(now),
    watch_id: row.id,
    ...fields,
    ...reasonFields(evaluation.reason),
    repeats: 0,
    classifier: 'RULE',
    trigger_kind: evaluation.kind,
    ...evaluationFields(evaluation),
    reverted: 0,
    detect_time: now,
    resolve_time: fields.state === 'pending' ? null : now,
    ack_time: null,
    before_snapshot_id: null,
    attempts: 0,
    before_evidence: row.evidence_before ?? '',
    after_evidence: row.evidence_after ?? '',
  };
}

/** The SHA of a compared text: the stored one when the view dropped nothing. */
export async function viewSha(c: Checked, view: Content, content: Content, sha: string): Promise<string> {
  return view === content ? sha : contentSha(view, c.config.trigger);
}

/** Stores the check's text as a snapshot, with its reading evidence. */
export function insertText(r: TextRead, encoded: { bytes: Uint8Array; lines: number }): number {
  return r.deps.store.insertSnapshot(r.row.id, r.at.now, r.sha, encoded, r.capture?.after ?? '');
}

/** A stored text as compared: the notified state's when the snapshot is gone (it never is: prune keeps it). */
export async function textOf(k: Compared, snapshotId: number | null): Promise<Content> {
  if (snapshotId === null || snapshotId === k.baselineRow.id) return k.baseline;
  const row = k.deps.store.snapshot(snapshotId);
  return row === undefined
    ? k.baseline
    : viewOf(await decodeSnapshot(row.body), k.config.normalize.ignoredLines).content;
}

/** A snapshot this check may write: the page's new text, or a text its two reads agree on. */
export interface Draft {
  readonly content: Content;
  readonly sha: string;
  readonly encoded: { bytes: Uint8Array; lines: number };
}

/** `content` with its SHA, ready to be stored. */
export async function draftOf(content: Content, sha: string): Promise<Draft> {
  return { content, sha, encoded: await encodeSnapshot(content) };
}

/** Records a change that is confirmed as soon as it is seen, and moves the notified state (inside a transaction). */
function confirmAtOnce(c: Checked, change: ChangeRow, seen: Partial<WatchRow>): void {
  const policy = policyOf(c);
  c.deps.store.insertChange(change);
  c.deps.store.updateWatch(c.row.id, {
    ...successFields(c, 'changed'),
    ...seen,
    ...(change.snapshot_id === null ? {} : { baseline_id: change.snapshot_id }),
  });
  countDecision(c.deps.store, c.row.id, change.detect_time, 'confirmed');
  c.deps.store.enqueue('change_confirmed', c.row.id, change.id, policy, c.at.now);
}

/**
 * Confirms a pending change inside a transaction: the change becomes CONFIRMED, the notified state moves to
 * `baselineId` (null: a revert keeps it), and the outbox gets the event.
 */
export function confirmIn(
  c: Checked,
  pending: ChangeRow,
  baselineId: number | null,
  seen: Partial<WatchRow>,
  fields: Partial<ChangeRow>,
): void {
  const policy = policyOf(c);
  c.deps.store.updateChange(pending.id, {
    ...fields,
    state: 'confirmed',
    resolve_time: c.at.now,
    snapshot_id: baselineId,
    before_snapshot_id: null,
  });
  c.deps.store.updateWatch(c.row.id, {
    ...successFields(c, 'changed'),
    ...seen,
    pending_change: null,
    ...(baselineId === null ? {} : { baseline_id: baselineId }),
  });
  countDecision(c.deps.store, c.row.id, pending.detect_time, 'confirmed');
  c.deps.store.enqueue('change_confirmed', c.row.id, pending.id, policy, c.at.now);
}

/**
 * Counts one more small change on the watch's last one when both are a page that keeps changing by itself, within a
 * day: a page with a turning banner would fill the drawer. False: there is none to count it on.
 */
function repeatsLast(c: Checked, reason: ChangeRow['small_reason']): boolean {
  if (reason !== 'SELF_CHANGING') return false;
  const [last] = c.deps.store.changes({ watchId: c.row.id, states: ['suppressed'], limit: 1 });
  if (last?.small_reason !== reason || c.at.now - last.detect_time >= DAY) return false;
  c.deps.store.updateChange(last.id, { repeats: last.repeats + 1, resolve_time: c.at.now });
  return true;
}

/** Records a suppressed change found just now, inside a transaction: the notified state stays. */
function suppressNew(c: Checked, change: ChangeRow, seen: Partial<WatchRow>): void {
  if (!repeatsLast(c, change.small_reason)) c.deps.store.insertChange(change);
  countDecision(c.deps.store, c.row.id, change.detect_time, 'suppressed');
  c.deps.store.updateWatch(c.row.id, { ...successFields(c, 'filtered'), ...seen });
}

/** Suppresses a pending change inside a transaction: the notified state stays, and `fields` hold the reason. */
export function suppressIn(c: Checked, pending: ChangeRow, seen: Partial<WatchRow>, fields: Partial<ChangeRow>): void {
  if (repeatsLast(c, fields.small_reason ?? null)) c.deps.store.deleteChange(pending.id);
  else
    c.deps.store.updateChange(pending.id, {
      ...fields,
      state: 'suppressed',
      resolve_time: c.at.now,
      snapshot_id: null,
      before_snapshot_id: null,
    });
  countDecision(c.deps.store, c.row.id, pending.detect_time, 'suppressed');
  c.deps.store.updateWatch(c.row.id, { ...successFields(c, 'filtered'), ...seen, pending_change: null });
}

/**
 * Records what one read shows against the notified state, inside a transaction: pending until the page is read again,
 * confirmed at once (a feed or structured source, skip_confirmation, or shadow mode keeping what would be dropped), or
 * suppressed with its reason. `draft` null: it is the text of the previous check. `remembered`: a small difference,
 * which the watch's memory keeps (reads.ts).
 */
export function recordDifference(k: Compared, evaluation: Evaluation, draft: Draft | null, remembered = false): void {
  const { deps, baselineRow } = k;
  const { now } = k.at;
  const row: WatchRow = { ...k.row, evidence_before: baselineRow.evidence_ref ?? '' };
  const snapshotId = draft === null ? (row.seen_snapshot_id ?? baselineRow.id) : insertText(k, draft.encoded);
  const seen = { ...k.seen, seen_snapshot_id: snapshotId };
  const next = evaluation.fired ? confirmRead(k) : null;
  if (next !== null) {
    const change = {
      ...changeRow(row, now, evaluation, { state: 'pending', shadow: 0, snapshot_id: snapshotId }),
      before_snapshot_id: row.seen_snapshot_id ?? baselineRow.id,
    };
    deps.store.insertChange(change);
    deps.store.updateWatch(row.id, { ...successFields(k, 'changed', next), ...seen, pending_change: change.id });
  } else if (evaluation.fired || k.shadow) {
    const shadow = evaluation.fired ? 0 : 1;
    confirmAtOnce(k, changeRow(row, now, evaluation, { state: 'confirmed', shadow, snapshot_id: snapshotId }), seen);
  } else {
    const change = changeRow(row, now, evaluation, { state: 'suppressed', shadow: 0, snapshot_id: null });
    suppressNew(k, change, remembered ? { ...seen, reads: withReads(readsOf(row), snapshotId) } : seen);
  }
}
