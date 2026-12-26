/**
 * Reversible Memory Dream rollback (../../docs/design.md): rolls back an entire Dream run or a single item (expanding
 * atomically to its merge group when merged), restoring both content and outgoing links while never overwriting any
 * memory modified or deleted after the Dream.
 */
import {
  DreamRollbackConflictSchema,
  DreamRollbackConflict_Reason as ConflictReason,
  type DreamRollbackConflict,
} from '@ziyixi/proto/memory/ui/v1/dream_pb';
import {
  RollbackMemoryDreamResponseSchema,
  type RollbackMemoryDreamRequest,
  type RollbackMemoryDreamResponse,
} from '@ziyixi/proto/memory/ui/v1/memory_ui_service_pb';
import { create } from '@ziyixi/proto/protobuf';
import { ownerDay } from './days.ts';
import { afterRevision, dreamMessage, parseSnapshot, UUID4 } from './dream-helpers.ts';
import { MEMORY_ID, stripMemoryPrefix } from './links.ts';
import { amend, etagOf, listOf, type Content, type Writing } from './memories.ts';
import { memoryError } from './reasons.ts';
import type { DreamChangeRow, MemoryRow, Store } from './store.ts';

function bad(message: string): never {
  throw memoryError('BAD_REQUEST', message);
}

function selectTargetChanges(all: readonly DreamChangeRow[], rawMemoryId: string): DreamChangeRow[] {
  if (rawMemoryId.trim() === '') return all.filter((row) => row.rolled_back_at === 0);
  const id = stripMemoryPrefix(rawMemoryId);
  if (!MEMORY_ID.test(id)) bad('memory_id is not a valid memory_id');
  const matching = all.filter((row) => row.memory_id === id);
  if (matching.length === 0) throw memoryError('NOT_FOUND', 'this Dream run has no change for that memory');
  const active = matching.filter((row) => row.rolled_back_at === 0);
  if (active.length === 0) return [];
  const groups = new Set(active.map((row) => row.merge_group).filter((group) => group > 0));
  return all.filter(
    (row) => row.rolled_back_at === 0 && (row.memory_id === id || (row.merge_group > 0 && groups.has(row.merge_group))),
  );
}

interface ConflictAnalysis {
  readonly clean: readonly DreamChangeRow[];
  readonly conflicts: readonly DreamRollbackConflict[];
}

function conflictOf(
  row: DreamChangeRow,
  reason: ConflictReason,
  current: MemoryRow | undefined,
): DreamRollbackConflict {
  return create(DreamRollbackConflictSchema, {
    memoryId: row.memory_id,
    reason,
    dreamAfterEtag: `r${String(afterRevision(row))}`,
    currentEtag: current === undefined ? '' : etagOf(current),
    currentWriter: current?.writer ?? '',
    currentSummary: current?.summary ?? '',
  });
}

function detectConflicts(store: Store, selected: readonly DreamChangeRow[]): ConflictAnalysis {
  const direct = new Map<number, DreamRollbackConflict>();
  const brokenGroups = new Set<number>();
  const currentBySeq = new Map<number, MemoryRow | undefined>();
  for (const row of selected) {
    const current = row.after_revision < 0 ? undefined : store.memory(row.memory_id);
    currentBySeq.set(row.seq, current);
    if (current === undefined) {
      direct.set(row.seq, conflictOf(row, ConflictReason.DELETED_AFTER_DREAM, undefined));
      if (row.merge_group > 0) brokenGroups.add(row.merge_group);
    } else if (current.revision !== row.after_revision) {
      direct.set(row.seq, conflictOf(row, ConflictReason.MODIFIED_AFTER_DREAM, current));
      if (row.merge_group > 0) brokenGroups.add(row.merge_group);
    }
  }
  const clean: DreamChangeRow[] = [];
  const conflicts: DreamRollbackConflict[] = [];
  for (const row of selected) {
    const found = direct.get(row.seq);
    if (found !== undefined) {
      conflicts.push(found);
      continue;
    }
    if (row.merge_group > 0 && brokenGroups.has(row.merge_group)) {
      conflicts.push(conflictOf(row, ConflictReason.MERGE_PEER_MODIFIED, currentBySeq.get(row.seq)));
      continue;
    }
    clean.push(row);
  }
  return { clean, conflicts };
}

function restoreOne(writing: Writing, row: DreamChangeRow, existing: ReadonlySet<string>, warnings: string[]): string {
  const current = writing.store.memory(row.memory_id);
  if (current === undefined) throw memoryError('INTERNAL', 'rollback target vanished inside transaction');
  const { confirmed_at: savedBefore, ...before } = parseSnapshot(row.before_json);
  const beforeConfirmedAt =
    savedBefore ?? writing.store.revision(row.memory_id, row.before_revision)?.confirmed_at ?? current.confirmed_at;
  const dreamAfterConfirmedAt =
    parseSnapshot(row.after_json).confirmed_at ??
    writing.store.revision(row.memory_id, row.after_revision)?.confirmed_at ??
    current.confirmed_at;
  const confirmedAt = current.confirmed_at > dreamAfterConfirmedAt ? current.confirmed_at : beforeConfirmedAt;
  const rawLinks = listOf(before.related);
  const safeLinks = rawLinks.filter((target) => target !== row.memory_id && existing.has(target));
  if (safeLinks.length < rawLinks.length) {
    warnings.push(`Skipped permanently deleted link target(s) while rolling back ${row.memory_id}`);
  }
  const mergedInto = before.merged_into !== '' && existing.has(before.merged_into) ? before.merged_into : '';
  const next: Content = {
    ...before,
    related: JSON.stringify(safeLinks),
    merged_into: mergedInto,
  };
  const updated = amend(writing, current, next, confirmedAt);
  writing.store.markDreamChangeRolledBack(row.dream_id, row.seq, writing.now, updated.revision);
  return row.memory_id;
}

/** Rolls back an entire Dream run or one item (or merge group) inside the caller's SQLite transaction. */
export function rollbackMemoryDream(
  writing: Writing,
  request: RollbackMemoryDreamRequest,
): RollbackMemoryDreamResponse {
  const dreamId = request.name
    .trim()
    .replace(/^memoryDreams\//, '')
    .toLowerCase();
  if (!UUID4.test(dreamId)) bad('name must be memoryDreams/{uuid4}');
  if (request.requestId.trim() !== '' && !UUID4.test(request.requestId.trim())) bad('request_id must be a UUID4');
  const run = writing.store.dreamRun(dreamId);
  if (run === undefined || run.change_count === 0) throw memoryError('NOT_FOUND', 'no Memory Dream run has this name');
  const all = writing.store.dreamChanges(dreamId);
  const selected = selectTargetChanges(all, request.memoryId);
  const { clean, conflicts } = detectConflicts(writing.store, selected);
  const existing = new Set(writing.store.memories().map((row) => row.id));
  const warnings: string[] = [];
  const rolledBackMemoryIds = clean.map((row) => restoreOne(writing, row, existing, warnings));
  const afterChanges = writing.store.dreamChanges(dreamId);
  if (afterChanges.length > 0 && afterChanges.every((row) => row.rolled_back_at > 0) && run.rolled_back_at === 0) {
    writing.store.markDreamRunRolledBack(dreamId, writing.now);
  }
  const updatedRun = writing.store.dreamRun(dreamId) ?? run;
  return create(RollbackMemoryDreamResponseSchema, {
    dream: dreamMessage(updatedRun, afterChanges, ownerDay(writing.now)),
    rolledBackMemoryIds,
    conflicts: [...conflicts],
    warnings,
  });
}
