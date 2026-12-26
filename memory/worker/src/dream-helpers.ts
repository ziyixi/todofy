/**
 * Pure helpers for Memory Dream (../../docs/design.md): UUID4 check, canonical request hashing, ask deduplication keys,
 * content snapshot serialization, deterministic quote/detail/polarity guards, and proto projection.
 */
import {
  DreamChangeSchema,
  MemoryDreamSchema,
  type DreamChange,
  type DreamChange_Kind as ChangeKind,
  type MemoryDream,
} from '@ziyixi/proto/memory/ui/v1/dream_pb';
import type { ApplyMemoryDreamRequest } from '@ziyixi/proto/memory/ui/v1/memory_ui_service_pb';
import { create } from '@ziyixi/proto/protobuf';
import { timestampFromMs } from '@ziyixi/proto/protobuf/wkt';
import { DETAIL_MAX, QUOTE_MAX } from './limits.ts';
import { stateOf, stripMemoryPrefix } from './links.ts';
import { contentOf, listOf, type Content } from './memories.ts';
import { memoryError } from './reasons.ts';
import type { DreamChangeRow, DreamRunRow, MemoryRow } from './store.ts';

export const UUID4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const ZH_NEGATION =
  /(?:不要|不能|不可|不会|不用|不必|(?<![特分区差类级性识告离个辨])别(?![人处名致墅的])|禁止|停用|拒绝|严禁|切勿|从不|不再|没有|没|讨厌|厌恶|反感|排斥|不(?![仅只光错凡]))/u;
const EN_NEGATION =
  /\b(?:never|no|not|don't|dont|doesn't|doesnt|won't|wont|can't|cant|cannot|avoid|stop|without|forbid|ban)\b/i;

/** Whether a summary states a negated preference/rule/fact (used to block auto-merging opposite polarities). */
export const hasNegation = (text: string): boolean => ZH_NEGATION.test(text) || EN_NEGATION.test(text);

/** Deterministic polarity contradiction guard: opposite negation polarity cannot be an exact-meaning duplicate. */
export const isPolarityContradiction = (sourceSummary: string, targetSummary: string): boolean =>
  hasNegation(sourceSummary) !== hasNegation(targetSummary);

/** Canonical deduplication key for a set of (memory_id, revision) pairs, e.g. `bar@r1+foo@r2`. */
export function askKey(members: readonly (readonly [string, number])[]): string {
  const unique = new Map<string, number>();
  for (const [id, rev] of members) unique.set(id, rev);
  return [...unique.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([id, rev]) => `${id}@r${String(rev)}`)
    .join('+');
}

// Old snapshots have only the content. No-change confirmations do not create a revision.
type Snapshot = Content & { confirmed_at?: number };
export const snapshotOf = (row: MemoryRow): string =>
  JSON.stringify({ ...contentOf(row), confirmed_at: row.confirmed_at });

export const parseSnapshot = (json: string): Snapshot => JSON.parse(json) as Snapshot;

/** Every change adds one revision. Never expose the internal deletion marker as a revision id. */
export const afterRevision = (row: DreamChangeRow): number =>
  row.after_revision < 0 ? row.before_revision + 1 : row.after_revision;

/** Deterministic SHA-256 hex digest of an ApplyMemoryDreamRequest for dream_id idempotency verification. */
export async function canonicalRequestHash(request: ApplyMemoryDreamRequest): Promise<string> {
  const canonical = {
    dream_id: request.dreamId.trim().toLowerCase(),
    summary: request.summary.trim(),
    operations: request.operations.map((op) => ({
      action: op.action,
      memory_id: stripMemoryPrefix(op.memoryId),
      expected_etag: op.expectedEtag.trim(),
      reason: op.reason.trim(),
      add_cues: [...new Set(op.addCues.map((c) => c.trim()).filter(Boolean))].sort(),
      add_related: [...new Set(op.addRelated.map(stripMemoryPrefix).filter(Boolean))].sort(),
      remove_related: [...new Set(op.removeRelated.map(stripMemoryPrefix).filter(Boolean))].sort(),
      target_memory_id: stripMemoryPrefix(op.targetMemoryId),
      target_expected_etag: op.targetExpectedEtag.trim(),
    })),
    recorded_asks: request.recordedAsks.map((ask) => ({
      kind: ask.kind.trim(),
      memory_ids: [...new Set(ask.memoryIds.map(stripMemoryPrefix).filter(Boolean))].sort(),
    })),
  };
  const bytes = new TextEncoder().encode(JSON.stringify(canonical));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Merges two quotes byte-for-byte without inventing or truncating owner words. */
export function mergeQuotes(targetQuote: string, sourceQuote: string): string {
  if (targetQuote === '' && sourceQuote === '') return '';
  if (targetQuote === '') return sourceQuote;
  if (sourceQuote === '') return targetQuote;
  if (targetQuote === sourceQuote || targetQuote.includes(sourceQuote)) return targetQuote;
  if (sourceQuote.includes(targetQuote)) return sourceQuote;
  const combined = `${targetQuote} / ${sourceQuote}`;
  if (Array.from(combined).length > QUOTE_MAX)
    throw memoryError('DREAM_INVARIANT_VIOLATION', 'combined quotes exceed limit; ask the owner');
  return combined;
}

/** Merges two details without dropping non-empty text; refuses overflow instead of truncating. */
export function mergeDetails(targetDetail: string, sourceDetail: string): string {
  if (sourceDetail === '' || targetDetail.includes(sourceDetail)) return targetDetail;
  if (targetDetail === '') return sourceDetail;
  const combined = `${targetDetail}\n\n${sourceDetail}`;
  if (Array.from(combined).length > DETAIL_MAX)
    throw memoryError('DREAM_INVARIANT_VIOLATION', 'combined details exceed limit; ask the owner');
  return combined;
}

function contentState(snapshot: Content, today: string) {
  return stateOf(snapshot as MemoryRow, today);
}

function changeMessage(row: DreamChangeRow, today: string): DreamChange {
  const before = parseSnapshot(row.before_json);
  const after = parseSnapshot(row.after_json);
  return create(DreamChangeSchema, {
    seq: row.seq,
    mergeGroup: row.merge_group,
    memoryId: row.memory_id,
    kind: row.kind as ChangeKind,
    reason: row.reason,
    beforeRevisionId: String(row.before_revision),
    afterRevisionId: String(afterRevision(row)),
    beforeSummary: before.summary,
    afterSummary: after.summary,
    beforeRelated: listOf(before.related),
    afterRelated: listOf(after.related),
    beforeState: contentState(before, today),
    afterState: contentState(after, today),
    rolledBack: row.rolled_back_at > 0,
    rollbackRevisionId: row.rollback_revision > 0 ? String(row.rollback_revision) : '',
  });
}

export function dreamMessage(run: DreamRunRow, changes: readonly DreamChangeRow[], today: string): MemoryDream {
  return create(MemoryDreamSchema, {
    name: `memoryDreams/${run.dream_id}`,
    writer: run.writer,
    createTime: timestampFromMs(run.created_at),
    summary: run.summary,
    rolledBack: run.rolled_back_at > 0,
    ...(run.rolled_back_at > 0 ? { rollbackTime: timestampFromMs(run.rolled_back_at) } : {}),
    changes: changes.map((row) => changeMessage(row, today)),
  });
}
