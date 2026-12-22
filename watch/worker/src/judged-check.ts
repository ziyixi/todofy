/**
 * Stages 4 to 6 for a page watched for any change or for new items (../../docs/design.md §5): what a check does with a
 * text that is judged by what it says (evaluate-reads.ts) against every read since the last report (reads.ts).
 *
 * - A new notified state is read once more a minute later (`learningRead`), without a change: what the two reads do not
 *   share moves by itself.
 * - A difference one read already shows to be small is recorded with its reason at once. Any other waits for a second
 *   read, a minute later (or the owner's longer delay), and is told when both reads have it. The page back at its
 *   notified state by then was a flicker; two reads of a value too far apart are read again, CONFIRM_ATTEMPTS_MAX times.
 * - A small difference is remembered, and the same text goes on being judged until it fills the memory: what stays is
 *   real in the end.
 */
import type { ReadConfig } from './config.ts';
import { contentSha, viewOf, type Content } from './content.ts';
import { agreedText, evaluateReads, isJudged, stillLoading } from './evaluate-reads.ts';
import { CONFIRM_ATTEMPTS_MAX, LEARNING_MS } from './limits.ts';
import { isSettling, readsOf, withReads } from './reads.ts';
import {
  confirmIn,
  confirmRead,
  confirmWindowMs,
  draftOf,
  evaluationFields,
  failCheck,
  insertText,
  MISREAD_SUMMARY,
  reasonFields,
  recordDifference,
  successFields,
  suppressIn,
  viewSha,
  type Checked,
  type CheckOutcome,
  type Compared,
  type Draft,
  type NextRead,
} from './record.ts';
import { decodeSnapshot } from './snapshot.ts';
import type { ChangeRow, SnapshotRow } from './store.ts';
import { LATE_REVERT_SUMMARY, REVERTED_SUMMARY } from './triggers.ts';

/** The second read of a new notified state, for a judged watch that confirms its changes. */
export function learningRead(c: Checked): NextRead | null {
  if (!isJudged(c.config) || c.row.state === 'paused') return null;
  const next = confirmRead(c);
  return next?.reread === true ? next : null;
}

/** The remembered reads as compared, the notified state first. */
async function loadReads(k: Compared, ids: readonly number[]): Promise<Content[]> {
  const known = new Map<number, Content>([[k.baselineRow.id, k.baseline]]);
  for (const id of new Set(ids)) {
    const row = known.has(id) ? undefined : k.deps.store.snapshot(id);
    if (row !== undefined)
      known.set(id, viewOf(await decodeSnapshot(row.body), k.config.normalize.ignoredLines).content);
  }
  return ids.map((id) => known.get(id)).filter((content) => content !== undefined);
}

/** What the two reads of a report agree on, to be stored: null when that is the newer read itself. */
async function agreedDraft(config: ReadConfig, older: Content, newer: Content): Promise<Draft | null> {
  const agreed = agreedText(config, older, newer);
  return agreed === newer ? null : draftOf(agreed, await contentSha(agreed, config.trigger));
}

/** The notified state and memory after a report whose two reads are `older` and `newer` (inside a transaction). */
function toldState(k: Compared, older: number, newer: number, agreed: Draft | null) {
  const told = agreed === null ? newer : insertText({ ...k, sha: agreed.sha }, agreed.encoded);
  return { baseline_id: told, reads: withReads([told], older, newer) };
}

/** The second read of a new notified state: what both share is what the owner is taken to know. */
async function learn(k: Compared): Promise<CheckOutcome> {
  const { deps, row, baselineRow } = k;
  const same = k.sha === baselineRow.sha;
  const draft = same ? null : await draftOf(k.content, k.sha);
  const agreed = same ? null : await agreedDraft(k.config, await decodeSnapshot(baselineRow.body), k.content);
  deps.transact(() => {
    const snapshotId = draft === null ? baselineRow.id : insertText(k, draft.encoded);
    deps.store.updateWatch(row.id, {
      ...successFields(k, 'unchanged'),
      ...k.seen,
      seen_snapshot_id: snapshotId,
      ...toldState(k, baselineRow.id, snapshotId, agreed),
    });
  });
  return 'unchanged';
}

/** A judged watch without a pending change; `masked`: 1 when only masked noise differs from the previous check. */
export async function checkJudged(k: Compared, masked: number): Promise<CheckOutcome> {
  const { deps, config, at, baselineRow } = k;
  const { id } = k.row;
  const ids = readsOf(k.row);
  if (ids.length === 1 && k.row.reads === null && at.now - baselineRow.created_at <= LEARNING_MS) return learn(k);

  const again = k.sha === k.row.seen_sha && k.row.seen_check_hash === k.row.check_hash;
  if (again && !isSettling(k.row)) {
    // Nothing new since the previous check.
    const count = { masked_count: k.row.masked_count + masked };
    deps.store.updateWatch(id, { ...successFields(k, 'unchanged'), ...k.seen, ...count });
    return 'unchanged';
  }
  if (k.shaOfView === k.baselineSha) {
    const back = ids.length > 1 ? { reads: withReads(ids, baselineRow.id) } : {};
    deps.store.updateWatch(id, {
      ...successFields(k, 'unchanged'),
      ...k.seen,
      seen_snapshot_id: baselineRow.id,
      ...back,
    });
    return 'unchanged';
  }
  if (stillLoading(config, k.baseline, k.view)) return failCheck(k, 'TOO_SHORT');
  const evaluation = evaluateReads(config, await loadReads(k, ids), [k.view]);
  const remembered = evaluation.verdict === 'small';
  if (again && !evaluation.fired) {
    // Judged again and still not real: nothing new to record, but it counts toward what stays.
    const reads =
      remembered && k.row.seen_snapshot_id !== null ? { reads: withReads(ids, k.row.seen_snapshot_id) } : {};
    deps.store.updateWatch(id, { ...successFields(k, 'unchanged'), ...k.seen, ...reads });
    return 'unchanged';
  }
  const draft = again ? null : await draftOf(k.content, k.sha);
  deps.transact(() => {
    recordDifference(k, evaluation, draft, remembered);
  });
  return 'changed';
}

/** The page back at its notified state while a change waited for its second read. */
function wentBack(k: Compared, pending: ChangeRow, candidate: SnapshotRow): void {
  const seen = {
    ...k.seen,
    seen_snapshot_id: k.baselineRow.id,
    reads: withReads(readsOf(k.row), candidate.id, k.baselineRow.id),
  };
  if (k.misread) {
    suppressIn(k, pending, seen, { ...reasonFields('FORMAT_ONLY'), summary: MISREAD_SUMMARY });
    return;
  }
  // It stayed longer than the window (its confirmation could not be fetched): it happened, and it went back.
  if (k.at.now > pending.detect_time + confirmWindowMs(k.config))
    confirmIn(k, pending, null, seen, { reverted: 1, summary: LATE_REVERT_SUMMARY });
  else if (k.shadow)
    confirmIn(k, pending, null, seen, {
      reverted: 1,
      summary: REVERTED_SUMMARY,
      shadow: 1,
      ...reasonFields('FLICKER'),
    });
  else suppressIn(k, pending, seen, { ...reasonFields('FLICKER'), summary: REVERTED_SUMMARY });
}

/** The second read of a judged watch's pending change. */
export async function confirmJudged(k: Compared, pending: ChangeRow, candidate: SnapshotRow): Promise<CheckOutcome> {
  const { deps, config, at, row } = k;
  const candidateText = await decodeSnapshot(candidate.body);
  const first = viewOf(candidateText, config.normalize.ignoredLines).content;
  const same = k.sha === candidate.sha || k.shaOfView === (await viewSha(k, first, candidateText, candidate.sha));
  if (!same && k.shaOfView === k.baselineSha) {
    deps.transact(() => {
      wentBack(k, pending, candidate);
    });
    return 'changed';
  }
  if (stillLoading(config, k.baseline, k.view)) return failCheck(k, 'TOO_SHORT');
  const ids = readsOf(row);
  const evaluation = evaluateReads(config, await loadReads(k, ids), [first, k.view]);
  const draft = same ? null : await draftOf(k.content, k.sha);
  const agreed = same || !evaluation.fired ? null : await agreedDraft(config, candidateText, k.content);
  const fields = {
    ...evaluationFields(evaluation),
    ...reasonFields(evaluation.reason),
    before_evidence: k.baselineRow.evidence_ref ?? pending.before_evidence ?? '',
    after_evidence: k.capture?.after ?? pending.after_evidence ?? '',
  };
  const more =
    evaluation.verdict === 'unclear' &&
    pending.attempts + 1 < CONFIRM_ATTEMPTS_MAX &&
    at.now <= pending.detect_time + confirmWindowMs(config);
  deps.transact(() => {
    const snapshotId = draft === null ? candidate.id : insertText(k, draft.encoded);
    const seen = { ...k.seen, seen_snapshot_id: snapshotId };
    if (more) {
      const next = { ...fields, snapshot_id: snapshotId, attempts: pending.attempts + 1 };
      deps.store.updateChange(pending.id, next);
      deps.store.updateWatch(row.id, { ...successFields(k, 'changed', confirmRead(k, true)), ...seen });
    } else if (evaluation.fired) {
      const told = toldState(k, candidate.id, snapshotId, agreed);
      confirmIn(k, pending, told.baseline_id, { ...seen, reads: told.reads }, fields);
    } else if (k.shadow) confirmIn(k, pending, snapshotId, seen, { ...fields, shadow: 1 });
    else {
      const small = evaluation.verdict === 'small' ? { reads: withReads(ids, candidate.id, snapshotId) } : {};
      suppressIn(k, pending, { ...seen, ...small }, fields);
    }
  });
  return 'changed';
}
