/**
 * Associations (`related` and `merged_into`) between memories: validation, canonicalization, 1-hop expansion
 * (never recursive, so cycles like A <-> B always terminate in one hop) and atomic link repointing on merge/rename.
 */
import { Memory_State as State, RelatedMemorySchema, type RelatedMemory } from '@ziyixi/proto/memory/ui/v1/memory_pb';
import { create } from '@ziyixi/proto/protobuf';
import { BACKLINKS_MAX, RELATED_MAX } from './limits.ts';
import { memoryError } from './reasons.ts';
import type { MemoryRow } from './store.ts';

export const MEMORY_ID = /^[a-z][a-z0-9-]{0,59}$/;
export const RETIRED_FLAG = '[已停用]';

export const stripMemoryPrefix = (raw: string): string => raw.trim().replace(/^memories\//, '');

/** Whether readers are handed it on the owner's day `today`. */
export const holds = (row: MemoryRow, today: string): boolean =>
  row.retired === 0 && (row.last_day === '' || row.last_day >= today);

export function stateOf(row: MemoryRow, today: string): State {
  if (row.retired === 1) return State.RETIRED;
  return holds(row, today) ? State.ACTIVE : State.EXPIRED;
}

/** Validates, deduplicates, and canonically sorts outgoing `related` memory_ids; rejects self-links and overflow. */
export function normalizeRelated(given: readonly string[], selfId: string): string[] {
  const seen = new Set<string>();
  for (const raw of given) {
    const id = stripMemoryPrefix(raw);
    if (!MEMORY_ID.test(id))
      throw memoryError('BAD_REQUEST', 'related memory_id is 1 to 60 of a-z, 0-9 and -, and starts with a letter');
    if (id === selfId) throw memoryError('BAD_REQUEST', 'a memory cannot link to itself');
    seen.add(id);
  }
  const sorted = [...seen].sort();
  if (sorted.length > RELATED_MAX)
    throw memoryError('BAD_REQUEST', `related has at most ${String(RELATED_MAX)} memories`);
  return sorted;
}

/** Verifies every target exists in `known`; refuses dangling links without echoing private IDs. */
export function checkTargetsExist(targets: readonly string[], known: ReadonlySet<string>): void {
  if (targets.some((id) => !known.has(id))) throw memoryError('LINK_TARGET_NOT_FOUND');
}

/** Computes the merged outgoing links of a surviving target, excluding `sourceId` and `targetId`. */
export function mergeRelatedLists(
  targetIds: readonly string[],
  sourceIds: readonly string[],
  exclude: ReadonlySet<string>,
): string[] {
  const merged = [...new Set([...targetIds, ...sourceIds])].filter((id) => !exclude.has(id)).sort();
  if (merged.length > RELATED_MAX)
    throw memoryError('BAD_REQUEST', `related has at most ${String(RELATED_MAX)} memories`);
  return merged;
}

/** Replaces `fromId` with `toId` inside `current`, deduplicating and dropping self-links. */
export function repointedList(current: readonly string[], selfId: string, fromId: string, toId: string): string[] {
  return [...new Set(current.map((id) => (id === fromId ? toId : id)))].filter((id) => id !== selfId).sort();
}

function relatedMessage(row: MemoryRow, today: string): RelatedMemory {
  const state = stateOf(row, today);
  return create(RelatedMemorySchema, {
    memoryId: row.id,
    summary: row.summary,
    state,
    flag: state === State.ACTIVE ? '' : RETIRED_FLAG,
  });
}

/** 1-hop outgoing `related` targets in canonical ID order. */
export function relatedMessages(
  targetIds: readonly string[],
  byId: ReadonlyMap<string, MemoryRow>,
  today: string,
): RelatedMemory[] {
  const out: RelatedMemory[] = [];
  for (const id of [...targetIds].sort()) {
    const row = byId.get(id);
    if (row !== undefined) out.push(relatedMessage(row, today));
  }
  return out;
}

/** 1-hop incoming `referenced_by` backlinks: active first, then by ID, capped at BACKLINKS_MAX. */
export function backlinkMessages(
  sourceIds: readonly string[],
  byId: ReadonlyMap<string, MemoryRow>,
  today: string,
): RelatedMemory[] {
  const rows = sourceIds
    .map((id) => byId.get(id))
    .filter((row): row is MemoryRow => row !== undefined)
    .sort(
      (a, b) =>
        Number(stateOf(a, today) !== State.ACTIVE) - Number(stateOf(b, today) !== State.ACTIVE) ||
        a.id.localeCompare(b.id),
    );
  return rows.slice(0, BACKLINKS_MAX).map((row) => relatedMessage(row, today));
}
