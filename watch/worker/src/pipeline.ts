/**
 * One scheduled check of one watch (../../docs/design.md §5): the deterministic noise pipeline from the fetch to the
 * recorded change, in order.
 *
 *   0. fetch and health gate (obtain.ts, extract/, health.ts): a failure counts toward BROKEN (3 in a row; its digest
 *      line once per run of failures) and pauses the watch after 14 days; it is never "no change";
 *   1. short-circuit: a 304, or the same raw bytes read with the same settings, skips the parse and the snapshot and
 *      writes only the scheduling rows (the watch and its host);
 *   2. extraction (extract/), 3. normalization and masks (content.ts, normalize.ts);
 *   4. the diff against the notified state, 5. the typed trigger (triggers.ts). A page watched for any change or for
 *      new items is judged by what it says instead, against every read since its last report (judged-check.ts);
 *   6. the confirmation fetch, for HTML sources only, about a minute later (or after the owner's longer delay): the same
 *      new text confirms; the page back at its notified state within the window is confirmed as `reverted`; a third
 *      version is evaluated again, and decided as it stands after CONFIRM_ATTEMPTS_MAX. A confirmation that keeps
 *      failing is retried at the confirmation pace only within the window (record.ts confirmWindowMs), and after it the
 *      change is confirmed as it was seen (with a note), never dropped;
 *   7. the AI judge: off in v1 (judge.ts);
 *   8. the record (record.ts): every suppressed difference keeps its reason; a confirmed one moves the notified state
 *      and goes to the notification outbox (notify.ts). In shadow mode a difference the rules would drop is confirmed
 *      anyway, with the reason it would have had.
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
import { countCheck, readMethod } from './activity.ts';
import { keepFound, lookSoon, readPlan } from './block-read.ts';
import { readConfig, readsPicture, settingsWatch, sha256Hex, type ReadConfig, type WatchConfig } from './config.ts';
import { buildContent, contentSha, sameContent, viewOf, type Content } from './content.ts';
import { earliestFetch } from './etiquette.ts';
import { isJudged } from './evaluate-reads.ts';
import { latestEvidence, saveEvidence, type EvidencePair } from './evidence.ts';
import { extractCapture, structuredCapture } from './evidence-extract.ts';
import { extract, type Extraction } from './extract/index.ts';
import { checkJudged, confirmJudged, learningRead } from './judged-check.ts';
import { ALARM_ERROR_RETRY_MS, CONFIRM_ATTEMPTS_MAX, REREAD_SPACING_MS, URL_MIN_SPACING_MS } from './limits.ts';
import { browserNextAt, failing, obtain, type Budget, type Obtained } from './obtain.ts';
import { changedPercent, knownPictures, pictureAnswer, unlessSelfChanging } from './picture-read.ts';
import { isSettling } from './reads.ts';
import {
  applyFailure,
  confirmIn,
  confirmRead,
  confirmWindowMs,
  decideAsSeen,
  draftOf,
  evaluationFields,
  failCheck,
  insertText,
  MISREAD_SUMMARY,
  reasonFields,
  recordDifference,
  successFields,
  suppressIn,
  textOf,
  viewSha,
  type CheckDeps,
  type Checked,
  type CheckOutcome,
  type Compared,
  type TextRead,
} from './record.ts';
import { alignKeys, alike, decodeSnapshot, encodeSnapshot, isOutdated } from './snapshot.ts';
import type { ChangeRow, SnapshotRow, Store, WatchRow } from './store.ts';
import {
  evaluate,
  LATE_REVERT_SUMMARY,
  NOTE_SETTINGS_CHANGED,
  NOTE_UNCONFIRMED,
  REVERTED_SUMMARY,
  SELF_CHANGING_PICTURE,
  type Evaluation,
} from './triggers.ts';

/** A config read back from storage: it was checked when saved, so only its shape matters here. */
export function storedConfig(row: Pick<WatchRow, 'settings'>): WatchConfig {
  const config = readConfig(settingsWatch(row.settings), { selectorOk: () => true, browserEnabled: true });
  if (typeof config === 'string') throw new Error('stored_settings_invalid');
  return config;
}

/** The settings of a check of `row` at `now` (block-read.ts). */
export function planOf(store: Store, row: WatchRow, now: number): ReadConfig {
  return readPlan(store, row, storedConfig(row), now);
}

type Answered = Extract<Obtained, { kind: 'answer' | 'not_modified' }>;

/**
 * Records a check that threw after it started (a bug, a storage error) as a failure of its own, INTERNAL_ERROR: it
 * counts toward BROKEN and the auto-pause like any failure, and is retried with a growing delay, never sooner than
 * URL_MIN_SPACING_MS after the watch's last request (written as soon as the request was made).
 */
export function recordInternalError(deps: CheckDeps, id: string, now: number): void {
  const row = deps.store.watch(id);
  if (row === undefined) return;
  let config: ReadConfig;
  try {
    config = planOf(deps.store, row, now);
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

/** Whether shadow mode runs for the watch at `now`. */
function shadowOn(row: WatchRow, now: number): boolean {
  return row.shadow_end !== null && row.shadow_end > now;
}

/** The page's answer; for a picture, compared with the pictures known. */
async function obtainFor(
  deps: CheckDeps,
  row: WatchRow,
  config: ReadConfig,
  budget: Budget,
  conditional: Parameters<typeof obtain>[3],
): Promise<Obtained> {
  if (config.block === undefined || !readsPicture(config)) return obtain(deps, config, budget, conditional);
  const known = await knownPictures(deps, row);
  if (known === null) return failing(config.uri)('EVIDENCE_UNAVAILABLE');
  const block = { ...config.block, pictures: known.map((picture) => picture.jpeg) };
  return pictureAnswer(await obtain(deps, { ...config, block }, budget, null), config, known);
}

/** One check of the watch `id`, started at `now`. */
export async function runCheck(deps: CheckDeps, id: string, now: number, budget: Budget): Promise<CheckOutcome> {
  const row = deps.store.watch(id);
  if (row === undefined) return 'missing';
  const config = planOf(deps.store, row, now);

  // Etiquette: the host's spacing and backoff, the page's own 15 minutes (a preview's fetch too; a minute for the one
  // reread of a page that differs), the browser's spacing.
  const spacing = row.reread === 1 ? REREAD_SPACING_MS : URL_MIN_SPACING_MS;
  let earliest = earliestFetch(now, deps.store.host(row.host), row.last_fetch_at, spacing);
  earliest = Math.max(earliest, deps.store.urlNextAt(config.uri, now, spacing) ?? 0);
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
  const obtained = await obtainFor(deps, row, config, budget, conditional);

  // The request counts for the URL's 15 minutes at once, whatever follows (an error below, the owner's edit meanwhile).
  const current = deps.store.watch(id);
  if (current !== undefined && obtained.fetchedAt !== null && sameUri(current, row))
    deps.store.updateWatch(id, { last_fetch_at: obtained.fetchedAt, reread: 0 });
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
  const outcome =
    obtained.kind === 'failed'
      ? failCheck(c, obtained.failure, obtained.retryAfter)
      : await readAnswer(c, obtained, sameSettings);
  if (outcome !== 'stale' && outcome !== 'deferred')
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
  // A picture seen before has its evidence already.
  if (obtained.kind !== 'answer' || !deps.evidenceStore || (readsPicture(config) && !obtained.evidence))
    return { row, capture: null, structured: null };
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
    // A plain request that does not find the block shows nothing of it (block-read.ts).
    const missed = config.block !== undefined && document.errors.includes('SELECTOR_MISS');
    if (!missed) {
      capture = await saveEvidence(deps.store, deps.evidenceStore, row, c.at.now, document);
      if (!capture) return null;
    }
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

/** Whether the same text is judged again: its small difference has not settled yet (reads.ts). */
function keepsJudging({ row, config }: Checked): boolean {
  return isJudged(config) && isSettling(row);
}

/** Stages 2 and 3: the text read, or the check's outcome when there is none (a failure, an unread 304). */
async function readText(
  c: Checked,
  obtained: Answered,
  structured: Extraction | null,
  sameBytes: boolean,
): Promise<{ content: Content; sha: string } | CheckOutcome> {
  const { deps, row, config } = c;
  // The pending candidate came from these very bytes; without one, so did the text last seen (a judged page whose small
  // difference is not settled yet).
  const pending = row.pending_change === null ? undefined : deps.store.change(row.id, row.pending_change);
  const keptId = row.pending_change === null ? row.seen_snapshot_id : pending?.snapshot_id;
  if (sameBytes && (row.pending_change !== null || keepsJudging(c))) {
    const snapshot = keptId == null ? undefined : deps.store.snapshot(keptId);
    if (snapshot === undefined) throw new Error('kept_snapshot_missing');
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
  if (!extraction.ok) return failCheck(c, extraction.failure);
  const built = buildContent(extraction.page, config.normalize, config.trigger, c.at.now);
  if (!built.ok) return failCheck(c, built.failure);
  const changed = changedPercent(config, obtained);
  const content = changed === undefined ? built.content : { ...built.content, changed };
  return { content, sha: await contentSha(content, config.trigger) };
}

/** What the text read says about the watched block: `misread` as record.ts has it. */
async function readOfBlock(c: Checked, obtained: Answered, content: Content, sha: string): Promise<boolean> {
  const { deps, row, config, at } = c;
  if (config.block === undefined) return false;
  if (obtained.kind === 'answer' && obtained.block !== undefined)
    return keepFound(deps.store, row, config, obtained.block, { content, now: at.now });
  if (sha !== row.seen_sha) lookSoon(deps.store, row, at.now);
  return false;
}

/** Whether the same bytes need no reading: the text they gave is the notified one, under the same settings. */
function isSettled(c: Checked): boolean {
  const { row } = c;
  return (
    row.pending_change === null &&
    row.seen_check_hash === row.check_hash &&
    row.baseline_id !== null &&
    row.baseline_read_hash === row.read_hash &&
    !keepsJudging(c)
  );
}

/** What the next request of this page is conditional on. */
function validatorsOf(obtained: Answered, rawSha: string | null, { check_hash: raw_check_hash }: WatchRow) {
  if (obtained.kind !== 'answer') return {};
  return {
    http_etag: obtained.etag,
    http_last_modified: obtained.lastModified,
    raw_sha: rawSha,
    raw_check_hash,
  };
}

/** Stages 1 to 3 of a check whose page answered: reading evidence, the short-circuit, the text read. */
async function readAnswer(c: Checked, obtained: Answered, sameSettings: boolean): Promise<CheckOutcome> {
  const evidence = await captureEvidence(c, obtained);
  if (evidence === null) return 'stale';
  const current = evidence.row;
  const k: Checked = { ...c, row: current };
  if (readsPicture(c.config) && obtained.kind === 'answer' && obtained.evidence && evidence.capture === null)
    return failCheck(k, 'EVIDENCE_UNAVAILABLE');

  // Stage 1: the short-circuit. A block the browser found is always read: where it is now is kept.
  const rawSha = obtained.kind === 'answer' ? await sha256Hex(obtained.body) : null;
  const found = obtained.kind === 'answer' && obtained.block !== undefined;
  const sameBytes = obtained.kind === 'not_modified' || (rawSha === current.raw_sha && sameSettings && !found);
  const validators = validatorsOf(obtained, rawSha, current);
  const outcomeOfSame = obtained.kind === 'not_modified' ? 'not_modified' : 'unchanged';
  if (sameBytes && isSettled(k)) {
    c.deps.store.updateWatch(current.id, { ...successFields(k, outcomeOfSame), ...validators });
    return outcomeOfSame;
  }
  const text = await readText(k, obtained, evidence.structured, sameBytes);
  if (typeof text === 'string') return text;
  const masked = !sameBytes && text.sha === current.seen_sha && current.seen_check_hash === current.check_hash ? 1 : 0;
  const seen = { seen_sha: text.sha, seen_check_hash: current.check_hash, ...validators };
  const misread = await readOfBlock(k, obtained, text.content, text.sha);
  // How the block is read next, and so how often it may be, is known now.
  const { intervalMinutes } = c.config.block === undefined ? c.config : planOf(c.deps.store, current, c.at.now);
  const config = { ...c.config, intervalMinutes };
  return compare({ ...k, config, capture: evidence.capture, ...text, seen, misread }, masked);
}

/** Stages 4 to 8: the text read against the notified state, and the record. */
async function compare(r: TextRead, masked: number): Promise<CheckOutcome> {
  const { deps, row: current, config } = r;
  const { id } = current;
  const baselineRow =
    current.baseline_id === null || current.baseline_read_hash !== current.read_hash
      ? null
      : deps.store.snapshot(current.baseline_id);
  if (baselineRow === undefined) throw new Error('baseline_missing');
  if (baselineRow === null) return setBaseline(r, NOTE_SETTINGS_CHANGED);
  const stored = await decodeSnapshot(baselineRow.body);
  const against = config.trigger.kind === 'any_change' || config.trigger.kind === 'new_item';
  if (against && isOutdated(stored, baselineRow.body.byteLength)) return setBaseline(r, NOTE_UNCONFIRMED);
  const judged = isJudged(config);
  const k = await comparedViews(r, baselineRow, stored, judged);
  if (current.pending_change !== null) {
    const pending = deps.store.change(id, current.pending_change);
    const candidate = pending?.snapshot_id == null ? undefined : deps.store.snapshot(pending.snapshot_id);
    if (pending === undefined || candidate === undefined) {
      deps.store.updateWatch(id, { pending_change: null, next_check_at: r.at.now });
      return 'stale';
    }
    return judged ? confirmJudged(k, pending, candidate) : confirmPending(k, pending, candidate);
  }
  return judged ? checkJudged(k, masked) : checkExact(k, masked);
}

/** The two comparable views and their hashes after aligning truncation and ignored lines. */
async function comparedViews(
  r: TextRead,
  baselineRow: SnapshotRow,
  stored: Content,
  judged: boolean,
): Promise<Compared> {
  const { row: current, config, at } = r;
  const ignored = config.normalize.ignoredLines;
  const [baselineText, text] = alike(stored, r.content);
  const baseline = viewOf(baselineText, ignored).content;
  const filtered = viewOf(text, ignored);
  // A page that supplied only ignored lines loaded successfully. Keep the notified text for the next real change.
  const view = judged && filtered.ignored > 0 && filtered.content.lines.length === 0 ? baseline : filtered.content;
  const cut = text !== r.content;
  const baselineSha = cut
    ? await contentSha(baseline, config.trigger)
    : await viewSha(r, baseline, baselineText, baselineRow.sha);
  return {
    ...r,
    // A different block is never the previous value of a number, date or other typed condition.
    row: r.misread && !judged ? { ...current, seen_snapshot_id: baselineRow.id, seen_sha: null } : current,
    baselineRow,
    baseline,
    baselineSha,
    view,
    shaOfView:
      view === baseline
        ? baselineSha
        : cut
          ? await contentSha(view, config.trigger)
          : await viewSha(r, view, text, r.sha),
    shadow: shadowOn(current, at.now),
  };
}

/**
 * Makes this text the notified state, without a change: the first one, what is read changed, or the stored one was
 * written in an older form. A change still pending was found with the old settings and cannot be confirmed against the
 * new ones: it is confirmed as it was seen, with `note`, rather than dropped.
 */
async function setBaseline(r: TextRead, note: string): Promise<CheckOutcome> {
  const { deps, row } = r;
  const pending = row.pending_change === null ? undefined : deps.store.change(row.id, row.pending_change);
  const encoded = await encodeSnapshot(r.content);
  deps.transact(() => {
    if (pending !== undefined) decideAsSeen(r, pending, note);
    const snapshotId = insertText(r, encoded);
    deps.store.updateWatch(row.id, {
      ...successFields(r, 'unchanged', learningRead(r)),
      ...r.seen,
      seen_snapshot_id: snapshotId,
      baseline_id: snapshotId,
      baseline_read_hash: row.read_hash,
      pending_change: null,
      reads: null,
    });
  });
  return 'unchanged';
}

/** The snapshot a change's lines start at, whose picture is the one before it (`seenId`: the previous check's). */
function shownAgainst(k: Compared, { since }: Evaluation, seenId: number | null): SnapshotRow {
  const seen = since === 'previous' && seenId !== null ? k.deps.store.snapshot(seenId) : undefined;
  return seen ?? k.baselineRow;
}

/** A watch whose texts are compared exactly (a typed trigger, a feed, JSON), without a pending change. */
async function checkExact(k: Compared, masked: number): Promise<CheckOutcome> {
  const { deps, row, config, baselineRow } = k;
  // Nothing new since the previous check.
  if (k.sha === row.seen_sha && row.seen_check_hash === row.check_hash) {
    const count = { masked_count: row.masked_count + masked };
    deps.store.updateWatch(row.id, { ...successFields(k, 'unchanged'), ...k.seen, ...count });
    return 'unchanged';
  }
  // Stages 4 and 5 (step 7, the AI judge, is off in v1: `deps.judge` is null and no watch may enable it).
  const [baseline, view] = alignKeys(k.baseline, k.view);
  const verdict = evaluate(config.trigger, baseline, await textOf(k, row.seen_snapshot_id), view);
  const evaluation = unlessSelfChanging(deps.store, row, config, verdict, k.at.now);
  // Back at the notified state (but for ignored lines) is no difference, unless it is an edge of its own: a restock
  // after a sell-out is news again, even at the text of the last one.
  const back = k.shaOfView === k.baselineSha || sameContent(baseline, view, config.trigger);
  if (back && !evaluation.fired) {
    // The same text in the older form is stored again with its items' own keys.
    if (k.baseline.legacy === true) return setBaseline(k, NOTE_UNCONFIRMED);
    deps.store.updateWatch(row.id, { ...successFields(k, 'unchanged'), ...k.seen, seen_snapshot_id: baselineRow.id });
    return 'unchanged';
  }
  const draft = await draftOf(k.content, k.sha);
  const from = shownAgainst(k, evaluation, row.seen_snapshot_id);
  deps.transact(() => {
    recordDifference({ ...k, baselineRow: from }, evaluation, draft);
  });
  return 'changed';
}

/** Stage 6: a pending change's confirmation, for a watch whose texts are compared exactly. */
async function confirmPending(k: Compared, pending: ChangeRow, candidate: SnapshotRow): Promise<CheckOutcome> {
  const { deps, row: current, config, at, seen } = k;
  const candidateText = await decodeSnapshot(candidate.body);
  const candidateView = viewOf(candidateText, config.normalize.ignoredLines).content;
  const candidateSha = await viewSha(k, candidateView, candidateText, candidate.sha);
  // The owner changed the trigger, the confirmation or the ignored lines since the change was found.
  const settingsChanged = current.seen_check_hash !== current.check_hash;
  const windowOpen = at.now <= pending.detect_time + confirmWindowMs(config);
  const picture = readsPicture(config);
  const beforeId = k.misread ? k.baselineRow.id : pending.before_snapshot_id;
  const fieldsOf = (evaluation: Evaluation) => ({
    ...evaluationFields(evaluation),
    ...reasonFields(evaluation.reason),
    before_evidence: shownAgainst(k, evaluation, beforeId).evidence_ref ?? pending.before_evidence ?? '',
    after_evidence: k.capture?.after ?? pending.after_evidence ?? '',
  });
  const [baseline, view] = alignKeys(k.baseline, k.view);
  const evaluated = async () => evaluate(config.trigger, baseline, await textOf(k, beforeId), view);
  if (k.sha === candidate.sha || k.shaOfView === candidateSha) {
    // The same new text: confirmed, and the notified state moves to it. Under changed settings it is evaluated again
    // first (the same edge, from the text before it): what the new rules drop is suppressed with its reason.
    const evaluation = settingsChanged || k.misread ? await evaluated() : null;
    deps.transact(() => {
      const seenNow = { ...seen, seen_snapshot_id: candidate.id };
      if (evaluation === null) confirmIn(k, pending, candidate.id, seenNow, {});
      else if (evaluation.fired || k.shadow)
        confirmIn(k, pending, candidate.id, seenNow, {
          ...fieldsOf(evaluation),
          shadow: evaluation.fired ? pending.shadow : 1,
        });
      else suppressIn(k, pending, seenNow, fieldsOf(evaluation));
    });
    return 'changed';
  }
  if (k.shaOfView === k.baselineSha) {
    // A -> B -> A: it happened, and it went back; within the window or after it (its confirmation could not be fetched).
    const summary = windowOpen ? REVERTED_SUMMARY : LATE_REVERT_SUMMARY;
    const back = { ...seen, seen_snapshot_id: k.baselineRow.id };
    deps.transact(() => {
      if (k.misread) suppressIn(k, pending, back, { ...reasonFields('FORMAT_ONLY'), summary: MISREAD_SUMMARY });
      else if (picture) suppressIn(k, pending, back, { ...reasonFields('FLICKER'), summary });
      else confirmIn(k, pending, null, back, { reverted: 1, summary });
    });
    return 'changed';
  }
  // A third version: evaluated again, from the text before the pending change.
  const evaluation = await evaluated();
  const draft = await draftOf(k.content, k.sha);
  const fields = fieldsOf(evaluation);
  deps.transact(() => {
    const snapshotId = insertText(k, draft.encoded);
    const seenNow = { ...seen, seen_snapshot_id: snapshotId };
    if (evaluation.fired && pending.attempts + 1 < CONFIRM_ATTEMPTS_MAX && windowOpen) {
      deps.store.updateChange(pending.id, { ...fields, snapshot_id: snapshotId, attempts: pending.attempts + 1 });
      deps.store.updateWatch(current.id, { ...successFields(k, 'changed', confirmRead(k, true)), ...seenNow });
    } else if (picture && evaluation.fired) {
      const moving = { ...reasonFields('SELF_CHANGING'), summary: SELF_CHANGING_PICTURE };
      suppressIn(k, pending, seenNow, { ...fields, ...moving });
    } else if (evaluation.fired || k.shadow) {
      confirmIn(k, pending, snapshotId, seenNow, { ...fields, shadow: evaluation.fired ? pending.shadow : 1 });
    } else suppressIn(k, pending, seenNow, fields);
  });
  return 'changed';
}

/** Whether two rows of a watch fetch the same URL (the stored settings hold the checked URI). */
function sameUri(a: Pick<WatchRow, 'settings'>, b: Pick<WatchRow, 'settings'>): boolean {
  if (a.settings === b.settings) return true;
  return (JSON.parse(a.settings) as { uri?: string }).uri === (JSON.parse(b.settings) as { uri?: string }).uri;
}
