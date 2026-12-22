import { latestEvidence, saveEvidence, type EvidencePair } from './evidence.ts';
import { extractCapture, structuredCapture } from './evidence-extract.ts';
/**
 * One scheduled check of one watch (../../docs/design.md §5): the deterministic noise pipeline from the fetch to the
 * recorded change, in order.
 *
 *   0. fetch and health gate (obtain.ts, extract/, health.ts): a failure counts toward BROKEN (3 in a row; its digest
 *      line once per run of failures) and pauses the watch after 14 days; it is never "no change";
 *   1. short-circuit: a 304, or the same raw bytes read with the same settings, skips the parse and the snapshot and
 *      writes only the scheduling rows (the watch and its host);
 *   2. extraction (extract/), 3. normalization and masks (content.ts, normalize.ts);
 *   4. the diff against the notified state, 5. the typed trigger (triggers.ts);
 *   6. the confirmation fetch about 15 minutes later, for HTML sources only: the same new text confirms; the page back at
 *      its notified state within the window is a flicker (suppressed for AnyChangeTrigger, confirmed as `reverted` for
 *      typed triggers); a third version is evaluated again, and decided as it stands after CONFIRM_ATTEMPTS_MAX. The
 *      window is CONFIRM_WINDOW_DELAYS delays from the detection: a confirmation that keeps failing is retried at the
 *      confirmation pace only within it, and after it the change is confirmed as it was seen (with a note), never
 *      dropped; a revert seen after it is a confirmed, reverted change, never a flicker;
 *   7. the AI judge: off in v1 (judge.ts);
 *   8. the record: every suppressed difference keeps its reason; a confirmed one moves the notified state and goes to
 *      the notification outbox (notify.ts). In shadow mode a difference the rules would drop is confirmed anyway, with
 *      the reason it would have had.
 *
 * A difference is recorded once: the text last processed (`seen_sha`) is not evaluated again until it changes, so a page
 * that stays below its threshold does not fill the drawer. The first check after creation, and after a change of what
 * is read, only sets the notified state; a change still pending then is confirmed as it was seen, with a note (the
 * owner hears of it; its confirmation cannot be compared any more). The owner's ignored lines are dropped from both
 * sides of every comparison (content.ts viewOf): ignoring a line keeps the notified state and a pending change, which
 * the confirmation fetch evaluates again under the new settings.
 *
 * The request is recorded on the watch as soon as it was made (`last_fetch_at`), whatever follows: a later error, or
 * the owner's edit meanwhile. The check's other writes go in one transaction after every await (the page was fetched
 * and parsed, the snapshot gzipped), and only if the watch's settings did not change meanwhile (an owner's update wins;
 * the result is dropped). A check that throws after its fetch is recorded as INTERNAL_ERROR (`recordInternalError`):
 * it counts toward BROKEN and the auto-pause, and waits at least the URL's 15 minutes. Reading evidence is saved
 * before the short-circuit, but its storage failing only leaves this check without capture refs (one log line with its
 * code); the rule check goes on. Nothing else here logs: the alarm logs counts.
 */
import { countCheck, countDecision, countFailure, readMethod } from './activity.ts';
import { readConfig, settingsWatch, sha256Hex, type WatchConfig } from './config.ts';
import { buildContent, contentSha, viewOf, type Content } from './content.ts';
import { confirmAt, earliestFetch, nextCheckAt, nextUtcMidnight } from './etiquette.ts';
import { extract, type Extraction } from './extract/index.ts';
import type { FailureCode } from './health.ts';
import { changeId } from './ids.ts';
import type { ChangeJudge } from './judge.ts';
import {
  ALARM_ERROR_RETRY_MS,
  AUTO_PAUSE_AFTER_MS,
  BROKEN_AFTER_FAILURES,
  CONFIRM_ATTEMPTS_MAX,
  CONFIRM_DELAY,
  CONFIRM_WINDOW_DELAYS,
  MINUTE,
  URL_MIN_SPACING_MS,
} from './limits.ts';
import { browserNextAt, obtain, type Budget, type Obtained, type ObtainDeps } from './obtain.ts';
import { decodeSnapshot, encodeSnapshot } from './snapshot.ts';
import type { ChangeRow, SnapshotRow, WatchRow } from './store.ts';
import {
  evaluate,
  keptDiff,
  LATE_REVERT_SUMMARY,
  NOTE_SETTINGS_CHANGED,
  NOTE_UNCONFIRMED,
  REVERTED_SUMMARY,
  type Evaluation,
} from './triggers.ts';

export interface CheckDeps extends ObtainDeps {
  /** Runs `fn` as one SQLite transaction (ctx.storage.transactionSync). */
  readonly transact: <T>(fn: () => T) => T;
  /** The AI judge (null in v1). */
  readonly judge: ChangeJudge | null;
  readonly evidenceStore?: R2Bucket | undefined;
}

export type CheckOutcome = 'missing' | 'deferred' | 'stale' | 'failed' | 'not_modified' | 'unchanged' | 'changed';

/** A config read back from storage: it was checked when saved, so only its shape matters here. */
export function storedConfig(row: Pick<WatchRow, 'settings'>): WatchConfig {
  const config = readConfig(settingsWatch(row.settings), { selectorOk: () => true, browserEnabled: true });
  if (typeof config === 'string') throw new Error('stored_settings_invalid');
  return config;
}

interface Scheduling {
  /** When the check started. */
  readonly now: number;
  /** When its request to the watched URL started (null: none was sent). */
  readonly fetchedAt: number | null;
}

/** A check that reached its page: the watch as it stands, its settings, the check's times and the HTTP status. */
interface Checked {
  readonly deps: CheckDeps;
  readonly row: WatchRow;
  readonly config: WatchConfig;
  readonly at: Scheduling;
  readonly status: number;
}

/** A check's text, read (stages 1 to 3). */
interface Read extends Checked {
  /** The reading evidence this check saved (null: none). */
  readonly capture: EvidencePair | null;
  readonly content: Content;
  readonly sha: string;
  /** The watch fields every later outcome writes: the text seen, and the response's validators. */
  readonly seen: Partial<WatchRow>;
}

/** A check's text against the notified state, both as compared (without the owner's ignored lines). */
interface Compared extends Read {
  readonly baselineRow: SnapshotRow;
  readonly baseline: Content;
  readonly baselineSha: string;
  readonly view: Content;
  readonly shaOfView: string;
  readonly shadow: boolean;
}

type Answered = Extract<Obtained, { kind: 'answer' | 'not_modified' }>;

/** How long after its detection a pending change is decided at the confirmation pace. */
export function confirmWindowMs(config: WatchConfig): number {
  return (
    CONFIRM_WINDOW_DELAYS * (config.confirmDelayMinutes ?? CONFIRM_DELAY.defaultMinutes) * MINUTE + URL_MIN_SPACING_MS
  );
}

/**
 * The writes of a successful check that every outcome shares, with its next check (a pending change's confirmation
 * comes first).
 */
function successFields(
  c: Checked,
  outcome: 'changed' | 'unchanged' | 'not_modified',
  confirmTime: number | null = null,
): Partial<WatchRow> {
  const { row, at } = c;
  const paused = row.state === 'paused';
  const lastFetch = at.fetchedAt ?? row.last_fetch_at;
  let next: number | null = null;
  if (confirmTime !== null) next = Math.max(confirmTime, (lastFetch ?? 0) + URL_MIN_SPACING_MS);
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
    ...(at.fetchedAt !== null ? { last_fetch_at: at.fetchedAt } : {}),
  };
}

/** Applies a failed check: counts, BROKEN, the auto-pause, the next try, and a pending change past its window. */
function applyFailure(c: Checked, failure: FailureCode, retryAfter: number | null): void {
  const { deps, row, config, at } = c;
  const failures = row.failures + 1;
  const start = row.failure_start ?? at.now;
  let state = row.state;
  let pauseReason = row.pause_reason;
  const events: ('watch_broken' | 'watch_paused')[] = [];
  if (state !== 'paused' && at.now - start >= AUTO_PAUSE_AFTER_MS) {
    state = 'paused';
    pauseReason = 'broken_too_long';
    events.push('watch_paused');
  } else if (state === 'active' && failures >= BROKEN_AFTER_FAILURES) {
    state = 'broken';
    events.push('watch_broken');
  }
  const lastFetch = at.fetchedAt ?? row.last_fetch_at;
  const spaced = (lastFetch ?? 0) + URL_MIN_SPACING_MS;
  const pending = row.pending_change === null ? undefined : deps.store.change(row.id, row.pending_change);
  const windowOpen = pending !== undefined && at.now <= pending.detect_time + confirmWindowMs(config);
  let next: number | null = state === 'paused' ? null : nextCheckAt(row.id, at.now, config.intervalMinutes, lastFetch);
  if (next !== null && windowOpen && config.confirmDelayMinutes !== null) {
    // Within its window a pending change is retried at its confirmation pace, not the regular one.
    next = Math.min(next, Math.max(at.now + config.confirmDelayMinutes * MINUTE, spaced));
  }
  if (next !== null && failure === 'INTERNAL_ERROR') {
    // A bug must not become a fetch loop: the delay doubles with every failure in a row, up to the regular interval.
    next = Math.min(next, Math.max(at.now + ALARM_ERROR_RETRY_MS * 2 ** Math.min(row.failures, 8), spaced));
  }
  if (next !== null && retryAfter !== null) next = Math.max(next, at.now + retryAfter);
  if (next !== null && failure === 'JS_QUOTA_EXHAUSTED') next = Math.max(next, nextUtcMidnight(at.now));
  deps.transact(() => {
    deps.store.updateWatch(row.id, {
      state,
      pause_reason: pauseReason,
      last_check_at: at.now,
      last_outcome: 'failed',
      last_failure: failure,
      last_http_status: c.status,
      failures,
      failure_start: start,
      check_requested: 0,
      next_check_at: next,
      ...(at.fetchedAt !== null ? { last_fetch_at: at.fetchedAt } : {}),
    });
    countFailure(deps.store, row.id, at.now, failures);
    for (const kind of events)
      deps.store.enqueue(kind, row.id, null, config.notify === 'none' ? 'none' : 'digest', at.now);
    // Past its window the change is decided as it was seen: the page showed it, and nothing refuted it.
    if (pending !== undefined && !windowOpen) decideAsSeen(c, pending, NOTE_UNCONFIRMED);
  });
}

/** Confirms a pending change as it was seen (no confirmation fetch could compare it), with `note` in its summary. */
export function decideAsSeen(c: Omit<Checked, 'status'>, pending: ChangeRow, note: string): void {
  const { deps, at } = c;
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
  deps.store.enqueue('change_confirmed', c.row.id, pending.id, c.config.notify, at.now);
}

/**
 * Records a check that threw after it started (a bug, a storage error) as a failure of its own, INTERNAL_ERROR: it
 * counts toward BROKEN and the auto-pause like any failure, and is retried with a growing delay, never sooner than
 * URL_MIN_SPACING_MS after the watch's last request (written as soon as the request was made).
 */
export function recordInternalError(deps: CheckDeps, id: string, now: number): void {
  const row = deps.store.watch(id);
  if (row === undefined) return;
  let config: WatchConfig;
  try {
    config = storedConfig(row);
  } catch {
    deps.store.updateWatch(id, {
      next_check_at: Math.max(now + ALARM_ERROR_RETRY_MS, (row.last_fetch_at ?? 0) + URL_MIN_SPACING_MS),
      check_requested: 0,
    });
    return;
  }
  applyFailure(
    { deps, row, config, at: { now, fetchedAt: null }, status: row.last_http_status },
    'INTERNAL_ERROR',
    null,
  );
  countCheck(deps.store, { method: readMethod(config), now, failed: true, answerMs: null });
}

/** The fields of a change that come from its evaluation. */
function evaluationFields(evaluation: Evaluation) {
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

/** A new change row (its fields from an evaluation). */
function changeRow(
  row: WatchRow,
  now: number,
  evaluation: Evaluation,
  fields: Pick<ChangeRow, 'state' | 'suppression' | 'shadow' | 'snapshot_id'>,
): ChangeRow {
  return {
    id: changeId(now),
    watch_id: row.id,
    ...fields,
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

/** Whether shadow mode runs for the watch at `now`. */
function shadowOn(row: WatchRow, now: number): boolean {
  return row.shadow_end !== null && row.shadow_end > now;
}

/** The SHA of a compared text: the stored one when the view dropped nothing. */
async function viewSha(view: Content, content: Content, sha: string): Promise<string> {
  return view === content ? sha : contentSha(view);
}

/** Stores the check's text as a snapshot, with its reading evidence. */
function insertText(r: Read, encoded: { bytes: Uint8Array; lines: number }): number {
  return r.deps.store.insertSnapshot(r.row.id, r.at.now, r.sha, encoded, r.capture?.after ?? '');
}

/** A stored text as compared: the notified state's when the snapshot is gone (it never is: prune keeps it). */
async function textOf(k: Compared, snapshotId: number | null): Promise<Content> {
  if (snapshotId === null || snapshotId === k.baselineRow.id) return k.baseline;
  const row = k.deps.store.snapshot(snapshotId);
  return row === undefined
    ? k.baseline
    : viewOf(await decodeSnapshot(row.body), k.config.normalize.ignoredLines).content;
}

/** One check of the watch `id`, started at `now`. */
export async function runCheck(deps: CheckDeps, id: string, now: number, budget: Budget): Promise<CheckOutcome> {
  const row = deps.store.watch(id);
  if (row === undefined) return 'missing';
  const config = storedConfig(row);

  // Etiquette: the host's spacing and backoff, the page's own 15 minutes (a preview's fetch too), the browser's spacing.
  let earliest = earliestFetch(now, deps.store.host(row.host), row.last_fetch_at);
  const urlFetched = deps.store.urlFetchedAt(config.uri, now);
  if (urlFetched !== null) earliest = Math.max(earliest, urlFetched + URL_MIN_SPACING_MS);
  if (config.fetcher === 'browser') earliest = Math.max(earliest, browserNextAt(deps.store));
  if (earliest > now) {
    deps.store.updateWatch(id, { next_check_at: earliest });
    return 'deferred';
  }

  const sameSettings = row.raw_check_hash === row.check_hash;
  // A pre-upgrade watch needs one full response before validators can reuse its richer reading evidence.
  const conditional =
    sameSettings &&
    (row.http_etag !== null || row.http_last_modified !== null) &&
    (!deps.evidenceStore || latestEvidence(deps.store, id) !== '')
      ? { etag: row.http_etag, lastModified: row.http_last_modified }
      : null;
  const obtained = await obtain(deps, config, budget, conditional);

  // The request counts for the URL's 15 minutes at once, whatever follows (an error below, the owner's edit meanwhile).
  const current = deps.store.watch(id);
  if (current !== undefined && obtained.fetchedAt !== null && sameUri(current, row))
    deps.store.updateWatch(id, { last_fetch_at: obtained.fetchedAt });
  // The owner may have changed or deleted the watch while it was fetched: their write wins.
  if (!current || current.check_hash !== row.check_hash) return 'stale';

  if (obtained.kind === 'deferred') {
    // A host on the way was busy or backing off (no failure of the page).
    deps.store.updateWatch(id, {
      next_check_at: Math.max(
        obtained.until,
        (obtained.fetchedAt ?? current.last_fetch_at ?? 0) + (obtained.fetched ? URL_MIN_SPACING_MS : 0),
      ),
    });
    return 'deferred';
  }
  const c: Checked = {
    deps,
    row: current,
    config,
    at: { now, fetchedAt: obtained.fetchedAt },
    status: obtained.status,
  };
  return settle(c, obtained, sameSettings);
}

/** The outcome of a page that answered or failed, and the check counted with the time its answer took (activity.ts). */
async function settle(
  c: Checked,
  obtained: Exclude<Obtained, { kind: 'deferred' }>,
  sameSettings: boolean,
): Promise<CheckOutcome> {
  const { now, fetchedAt } = c.at;
  const answerMs = obtained.kind === 'failed' || fetchedAt === null ? null : c.deps.now() - fetchedAt;
  let outcome: CheckOutcome = 'failed';
  if (obtained.kind === 'failed') applyFailure(c, obtained.failure, obtained.retryAfter);
  else outcome = await readAnswer(c, obtained, sameSettings);
  if (outcome !== 'stale')
    countCheck(c.deps.store, { method: readMethod(c.config), now, failed: outcome === 'failed', answerMs });
  return outcome;
}

/**
 * Saves the page's reading evidence, which precedes the text and raw-byte short-circuits: images and controls may
 * change alone. A feed's or JSON's capture is the rule extraction's own lines, so that source is parsed once. Null:
 * the watch changed meanwhile.
 */
async function captureEvidence(
  c: Checked,
  obtained: Answered,
): Promise<{ row: WatchRow; capture: EvidencePair | null; structured: Extraction | null } | null> {
  const { deps, config, row } = c;
  if (obtained.kind !== 'answer' || !deps.evidenceStore) return { row, capture: null, structured: null };
  let capture: EvidencePair | null = null;
  let structured: Extraction | null = null;
  if (config.source.kind !== 'html' && !obtained.evidence) {
    structured = await extract({
      source: config.source,
      contentType: obtained.contentType,
      body: obtained.body,
      url: obtained.finalUrl,
      blocks: false,
    });
  }
  try {
    const document =
      obtained.evidence ??
      (structured
        ? structuredCapture(structured, obtained.finalUrl)
        : await extractCapture({
            body: obtained.body,
            contentType: obtained.contentType,
            finalUrl: obtained.finalUrl,
            source: config.source,
          }));
    capture = await saveEvidence(deps.store, deps.evidenceStore, row, c.at.now, document);
    if (!capture) return null;
  } catch {
    console.warn(JSON.stringify({ event: 'evidence_capture', watch: row.id, error_code: 'EVIDENCE_UNAVAILABLE' }));
  }
  const refreshed = deps.store.watch(row.id);
  if (!refreshed || refreshed.check_hash !== row.check_hash) return null;
  return {
    row:
      capture === null ? refreshed : { ...refreshed, evidence_before: capture.before, evidence_after: capture.after },
    capture,
    structured,
  };
}

/** Stages 2 and 3: the text read, or the check's outcome when there is none (a failure, an unread 304). */
async function readText(
  c: Checked,
  obtained: Answered,
  structured: Extraction | null,
  sameBytes: boolean,
): Promise<{ content: Content; sha: string } | CheckOutcome> {
  const { deps, row, config } = c;
  if (sameBytes && row.pending_change !== null) {
    // The pending candidate came from these very bytes.
    const pending = deps.store.change(row.id, row.pending_change);
    const snapshot =
      pending?.snapshot_id === null || pending === undefined ? undefined : deps.store.snapshot(pending.snapshot_id);
    if (snapshot === undefined) throw new Error('pending_snapshot_missing');
    return { content: await decodeSnapshot(snapshot.body), sha: snapshot.sha };
  }
  if (obtained.kind !== 'answer') {
    // A 304 for settings whose text was never read (cannot happen: validators are sent only with the same settings).
    deps.store.updateWatch(row.id, successFields(c, 'not_modified'));
    return 'not_modified';
  }
  const extraction =
    structured ??
    (await extract({
      source: config.source,
      contentType: obtained.contentType,
      body: obtained.body,
      url: obtained.finalUrl,
      blocks: false,
    }));
  if (!extraction.ok) {
    applyFailure(c, extraction.failure, null);
    return 'failed';
  }
  const built = buildContent(extraction.page, config.normalize, config.trigger);
  if (!built.ok) {
    applyFailure(c, built.failure, null);
    return 'failed';
  }
  return { content: built.content, sha: await contentSha(built.content) };
}

/** Stages 1 to 3 of a check whose page answered: reading evidence, the short-circuit, the text read. */
async function readAnswer(c: Checked, obtained: Answered, sameSettings: boolean): Promise<CheckOutcome> {
  const evidence = await captureEvidence(c, obtained);
  if (evidence === null) return 'stale';
  const current = evidence.row;
  const k: Checked = { ...c, row: current };

  // Stage 1: the short-circuit.
  const rawSha = obtained.kind === 'answer' ? await sha256Hex(obtained.body) : null;
  const sameBytes = obtained.kind === 'not_modified' || (rawSha === current.raw_sha && sameSettings);
  const validators =
    obtained.kind === 'answer'
      ? {
          http_etag: obtained.etag,
          http_last_modified: obtained.lastModified,
          raw_sha: rawSha,
          raw_check_hash: current.check_hash,
        }
      : {};
  const outcomeOfSame = obtained.kind === 'not_modified' ? 'not_modified' : 'unchanged';
  if (
    sameBytes &&
    current.pending_change === null &&
    current.seen_check_hash === current.check_hash &&
    current.baseline_id !== null &&
    current.baseline_read_hash === current.read_hash
  ) {
    c.deps.store.updateWatch(current.id, { ...successFields(k, outcomeOfSame), ...validators });
    return outcomeOfSame;
  }
  const text = await readText(k, obtained, evidence.structured, sameBytes);
  if (typeof text === 'string') return text;
  const masked = !sameBytes && text.sha === current.seen_sha && current.seen_check_hash === current.check_hash ? 1 : 0;
  const seen = { seen_sha: text.sha, seen_check_hash: current.check_hash, ...validators };
  return compare({ ...k, capture: evidence.capture, ...text, seen }, masked);
}

/** Stages 4 to 8: the text read against the notified state, and the record. */
async function compare(r: Read, masked: number): Promise<CheckOutcome> {
  const { deps, row: current, config, at } = r;
  const { id } = current;
  const { now } = at;
  // No notified state yet, or what is read changed: this text becomes the notified state, without a change. A change
  // still pending was found with the old settings and cannot be confirmed against the new ones: it is confirmed as
  // it was seen, with a note, rather than dropped.
  if (current.baseline_id === null || current.baseline_read_hash !== current.read_hash) {
    const pending = current.pending_change === null ? undefined : deps.store.change(id, current.pending_change);
    const encoded = await encodeSnapshot(r.content);
    deps.transact(() => {
      if (pending !== undefined) decideAsSeen(r, pending, NOTE_SETTINGS_CHANGED);
      const snapshotId = insertText(r, encoded);
      deps.store.updateWatch(id, {
        ...successFields(r, 'unchanged'),
        ...r.seen,
        seen_snapshot_id: snapshotId,
        baseline_id: snapshotId,
        baseline_read_hash: current.read_hash,
        pending_change: null,
      });
    });
    return 'unchanged';
  }
  const baselineRow = deps.store.snapshot(current.baseline_id);
  if (baselineRow === undefined) throw new Error('baseline_missing');
  const ignored = config.normalize.ignoredLines;
  const baselineText = await decodeSnapshot(baselineRow.body);
  const baseline = viewOf(baselineText, ignored).content;
  const baselineSha = await viewSha(baseline, baselineText, baselineRow.sha);
  const view = viewOf(r.content, ignored).content;
  const shaOfView = await viewSha(view, r.content, r.sha);
  const k: Compared = { ...r, baselineRow, baseline, baselineSha, view, shaOfView, shadow: shadowOn(current, now) };

  if (current.pending_change !== null) return confirmPending(k, current.pending_change);

  // Nothing new since the previous check.
  if (r.sha === current.seen_sha && current.seen_check_hash === current.check_hash) {
    deps.store.updateWatch(id, {
      ...successFields(r, 'unchanged'),
      ...r.seen,
      masked_count: current.masked_count + masked,
    });
    return 'unchanged';
  }
  const row = { ...current, evidence_before: baselineRow.evidence_ref ?? '' };
  const previous = await textOf(k, current.seen_snapshot_id);
  // Back at the notified state (but for ignored lines): nothing to record, and it is the previous check's text from now on.
  if (shaOfView === baselineSha) {
    deps.store.updateWatch(id, { ...successFields(r, 'unchanged'), ...r.seen, seen_snapshot_id: baselineRow.id });
    return 'unchanged';
  }

  // Stages 4 and 5 (step 7, the AI judge, is off in v1: `deps.judge` is null and no watch may enable it).
  const evaluation = evaluate(config.trigger, baseline, previous, view);
  const encoded = await encodeSnapshot(r.content);
  deps.transact(() => {
    const snapshotId = insertText(r, encoded);
    const seenNow = { ...r.seen, seen_snapshot_id: snapshotId };
    if (!evaluation.fired && !k.shadow) {
      deps.store.insertChange(
        changeRow(row, now, evaluation, {
          state: 'suppressed',
          suppression: evaluation.reason,
          shadow: 0,
          snapshot_id: null,
        }),
      );
      countDecision(deps.store, id, now, 'suppressed');
      deps.store.updateWatch(id, { ...successFields(r, 'changed'), ...seenNow });
    } else if (evaluation.fired && config.confirmDelayMinutes !== null) {
      const change = {
        ...changeRow(row, now, evaluation, { state: 'pending', suppression: null, shadow: 0, snapshot_id: snapshotId }),
        before_snapshot_id: current.seen_snapshot_id ?? baselineRow.id,
      };
      deps.store.insertChange(change);
      const confirmTime = confirmAt(id, at.fetchedAt ?? now, config.confirmDelayMinutes);
      deps.store.updateWatch(id, {
        ...successFields(r, 'changed', confirmTime),
        ...seenNow,
        pending_change: change.id,
      });
    } else {
      // Confirmed at once: a feed or structured source, skip_confirmation, or shadow mode keeping what would be dropped.
      const change = changeRow(row, now, evaluation, {
        state: 'confirmed',
        suppression: evaluation.fired ? null : evaluation.reason,
        shadow: evaluation.fired ? 0 : 1,
        snapshot_id: snapshotId,
      });
      deps.store.insertChange(change);
      deps.store.updateWatch(id, { ...successFields(r, 'changed'), ...seenNow, baseline_id: snapshotId });
      countDecision(deps.store, id, now, 'confirmed');
      deps.store.enqueue('change_confirmed', id, change.id, config.notify, now);
    }
  });
  return 'changed';
}

/** Stage 6: a pending change's confirmation. */
async function confirmPending(k: Compared, pendingId: string): Promise<CheckOutcome> {
  const { deps, row: current, config, at, seen } = k;
  const { id } = current;
  const { now } = at;
  const pending = deps.store.change(id, pendingId);
  const candidate = pending?.snapshot_id == null ? undefined : deps.store.snapshot(pending.snapshot_id);
  if (pending === undefined || candidate === undefined) {
    deps.store.updateWatch(id, { pending_change: null, next_check_at: now });
    return 'stale';
  }
  const candidateText = await decodeSnapshot(candidate.body);
  const candidateView = viewOf(candidateText, config.normalize.ignoredLines).content;
  const candidateSha = await viewSha(candidateView, candidateText, candidate.sha);
  // The owner changed the trigger, the confirmation or the ignored lines since the change was found.
  const settingsChanged = current.seen_check_hash !== current.check_hash;
  const windowOpen = now <= pending.detect_time + confirmWindowMs(config);
  const fieldsOf = (evaluation: Evaluation) => ({
    ...evaluationFields(evaluation),
    before_evidence: k.baselineRow.evidence_ref ?? pending.before_evidence ?? '',
    after_evidence: k.capture?.after ?? pending.after_evidence ?? '',
  });
  if (k.shaOfView === candidateSha) {
    // The same new text: confirmed, and the notified state moves to it. Under changed settings it is evaluated again
    // first (the same edge, from the text before it): what the new rules drop is suppressed with its reason.
    const evaluation = settingsChanged
      ? evaluate(config.trigger, k.baseline, await textOf(k, pending.before_snapshot_id), k.view)
      : null;
    deps.transact(() => {
      const seenNow = { ...seen, seen_snapshot_id: candidate.id };
      if (evaluation === null) confirmIn(k, pending, candidate.id, seenNow, {});
      else if (evaluation.fired || k.shadow)
        confirmIn(k, pending, candidate.id, seenNow, {
          ...fieldsOf(evaluation),
          ...(evaluation.fired ? {} : { shadow: 1, suppression: evaluation.reason }),
        });
      else suppressIn(k, pending, seenNow, { ...fieldsOf(evaluation), suppression: evaluation.reason });
    });
    return 'changed';
  }
  if (k.shaOfView === k.baselineSha) {
    const typed = config.trigger.kind !== 'any_change';
    const seenNow = { ...seen, seen_snapshot_id: k.baselineRow.id };
    deps.transact(() => {
      if (!windowOpen) {
        // B stayed longer than the window (its confirmation could not be fetched): it happened, and it went back.
        confirmIn(k, pending, null, seenNow, { reverted: 1, summary: LATE_REVERT_SUMMARY });
      } else if (typed || k.shadow) {
        // A -> B -> A within the window: the notified state stays.
        confirmIn(k, pending, null, seenNow, {
          reverted: 1,
          summary: REVERTED_SUMMARY,
          ...(typed ? {} : { shadow: 1, suppression: 'FLICKER' as const }),
        });
      } else {
        suppressIn(k, pending, seenNow, { suppression: 'FLICKER', summary: REVERTED_SUMMARY });
      }
    });
    return 'changed';
  }
  // A third version: evaluated again, from the text before the pending change.
  const evaluation = evaluate(config.trigger, k.baseline, await textOf(k, pending.before_snapshot_id), k.view);
  const encoded = await encodeSnapshot(k.content);
  const fields = fieldsOf(evaluation);
  deps.transact(() => {
    const snapshotId = insertText(k, encoded);
    const seenNow = { ...seen, seen_snapshot_id: snapshotId };
    if (evaluation.fired && pending.attempts + 1 < CONFIRM_ATTEMPTS_MAX && windowOpen) {
      deps.store.updateChange(pending.id, { ...fields, snapshot_id: snapshotId, attempts: pending.attempts + 1 });
      const confirmTime = confirmAt(
        id,
        at.fetchedAt ?? now,
        config.confirmDelayMinutes ?? CONFIRM_DELAY.defaultMinutes,
      );
      deps.store.updateWatch(id, { ...successFields(k, 'changed', confirmTime), ...seenNow });
    } else if (evaluation.fired || k.shadow) {
      confirmIn(k, pending, snapshotId, seenNow, {
        ...fields,
        ...(evaluation.fired ? {} : { shadow: 1, suppression: evaluation.reason }),
      });
    } else {
      suppressIn(k, pending, seenNow, { ...fields, suppression: evaluation.reason });
    }
  });
  return 'changed';
}

/** Whether two rows of a watch fetch the same URL (the stored settings hold the checked URI). */
function sameUri(a: Pick<WatchRow, 'settings'>, b: Pick<WatchRow, 'settings'>): boolean {
  if (a.settings === b.settings) return true;
  return (JSON.parse(a.settings) as { uri?: string }).uri === (JSON.parse(b.settings) as { uri?: string }).uri;
}

/**
 * Confirms a pending change inside a transaction: the change becomes CONFIRMED, the notified state moves to
 * `baselineId` (null: a revert keeps it), and the outbox gets the event.
 */
function confirmIn(
  c: Checked,
  pending: ChangeRow,
  baselineId: number | null,
  seen: Partial<WatchRow>,
  fields: Partial<ChangeRow>,
): void {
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
  c.deps.store.enqueue('change_confirmed', c.row.id, pending.id, c.config.notify, c.at.now);
}

/** Suppresses a pending change inside a transaction: the notified state stays, and `fields` hold the reason. */
function suppressIn(c: Checked, pending: ChangeRow, seen: Partial<WatchRow>, fields: Partial<ChangeRow>): void {
  c.deps.store.updateChange(pending.id, {
    ...fields,
    state: 'suppressed',
    resolve_time: c.at.now,
    snapshot_id: null,
    before_snapshot_id: null,
  });
  countDecision(c.deps.store, c.row.id, pending.detect_time, 'suppressed');
  c.deps.store.updateWatch(c.row.id, { ...successFields(c, 'changed'), ...seen, pending_change: null });
}
