/**
 * Atomic, server-enforced Memory Dream execution (../../docs/design.md): validates all 9 safety invariants before
 * writing anything inside a single SQLite transaction, records complete before/after snapshots for full or single-item
 * rollback, enforces dream_id idempotency, and persists asked-owner deduplication keys.
 */
import {
  DreamChange_Kind as ChangeKind,
  DreamOperation_Action as Action,
  type DreamAsk,
  type DreamOperation,
} from '@ziyixi/proto/memory/ui/v1/dream_pb';
import {
  ApplyMemoryDreamResponseSchema,
  type ApplyMemoryDreamRequest,
  type ApplyMemoryDreamResponse,
} from '@ziyixi/proto/memory/ui/v1/memory_ui_service_pb';
import { create } from '@ziyixi/proto/protobuf';
import { ownerDay } from './days.ts';
import {
  askKey,
  dreamMessage,
  isPolarityContradiction,
  mergeDetails,
  mergeQuotes,
  snapshotOf,
  UUID4,
} from './dream-helpers.ts';
import {
  CUE_MAX,
  CUES_MAX,
  DREAM_ASK_KIND_MAX,
  DREAM_ASKS_MAX,
  DREAM_OPS_MAX,
  DREAM_REASON_MAX,
  DREAM_SUMMARY_MAX,
  MUTES_MAX,
  RELATED_MAX,
} from './limits.ts';
import {
  checkTargetsExist,
  holds,
  MEMORY_ID,
  mergeRelatedLists,
  normalizeRelated,
  repointedList,
  stripMemoryPrefix,
} from './links.ts';
import { amend, contentOf, etagOf, listOf, type Content, type Writing } from './memories.ts';
import { memoryError } from './reasons.ts';
import { looksSecret } from './secret.ts';
import type { DreamAskRow, DreamChangeRow, DreamRunRow, MemoryRow, Store } from './store.ts';

interface PlannedWrite {
  readonly id: string;
  readonly kind: ChangeKind;
  readonly mergeGroup: number;
  readonly reason: string;
  readonly before: MemoryRow;
  readonly next: Content;
  /** When it was last confirmed, for a merge; the memory's own time otherwise. */
  readonly confirmedAt?: number;
}

interface PlanContext {
  readonly store: Store;
  readonly byId: ReadonlyMap<string, MemoryRow>;
  readonly known: ReadonlySet<string>;
  readonly touched: Set<string>;
  readonly today: string;
}

const longer = (text: string, most: number): boolean => Array.from(text).length > most;

function bad(message: string): never {
  throw memoryError('BAD_REQUEST', message);
}

function violate(message: string): never {
  throw memoryError('DREAM_INVARIANT_VIOLATION', message);
}

function requireMemory(byId: ReadonlyMap<string, MemoryRow>, raw: string, label: string): MemoryRow {
  const id = stripMemoryPrefix(raw);
  if (!MEMORY_ID.test(id)) bad(`${label} is not a valid memory_id`);
  const row = byId.get(id);
  if (row === undefined) throw memoryError('NOT_FOUND', `no memory has this name (${label})`);
  return row;
}

function requireEtag(expected: string, row: MemoryRow): void {
  const trimmed = expected.trim();
  if (trimmed === '') bad('expected_etag is required');
  if (trimmed !== etagOf(row)) throw memoryError('ETAG_MISMATCH');
}

function claim(touched: Set<string>, id: string): void {
  if (touched.has(id)) bad('each memory may be changed at most once per Dream batch');
  touched.add(id);
}

function mergeCues(existing: readonly string[], added: readonly string[]): string {
  const next = [...new Set([...existing, ...added.map((cue) => cue.trim()).filter(Boolean)])];
  if (next.length > CUES_MAX || next.some((cue) => longer(cue, CUE_MAX)))
    violate(`cues exceed limit (${String(CUES_MAX)} of ${String(CUE_MAX)} chars)`);
  if (next.some(looksSecret)) throw memoryError('LOOKS_SECRET');
  return JSON.stringify(next);
}

function checkReason(raw: string): string {
  const reason = raw.trim();
  if (reason === '' || longer(reason, DREAM_REASON_MAX)) bad(`reason is 1 to ${String(DREAM_REASON_MAX)} characters`);
  if (looksSecret(reason)) throw memoryError('LOOKS_SECRET');
  return reason;
}

function planEnrich(ctx: PlanContext, op: DreamOperation, reason: string): PlannedWrite[] {
  if (op.targetMemoryId.trim() !== '' || op.targetExpectedEtag.trim() !== '')
    bad('target_memory_id is only for ACTION_MERGE');
  const before = requireMemory(ctx.byId, op.memoryId, 'memory_id');
  requireEtag(op.expectedEtag, before);
  if (!holds(before, ctx.today)) violate('ACTION_ENRICH only applies to active memories');
  claim(ctx.touched, before.id);
  const nextCues = mergeCues(listOf(before.cues), op.addCues);
  const added = normalizeRelated(op.addRelated, before.id);
  checkTargetsExist(added, ctx.known);
  const removed = new Set(op.removeRelated.map(stripMemoryPrefix).filter(Boolean));
  for (const id of removed) if (!MEMORY_ID.test(id)) bad('remove_related contains an invalid memory_id');
  const nextLinks = [...new Set([...listOf(before.related).filter((id) => !removed.has(id)), ...added])].sort();
  if (nextLinks.length > RELATED_MAX) bad(`related has at most ${String(RELATED_MAX)} memories`);
  const nextRelated = JSON.stringify(nextLinks);
  if (nextCues === before.cues && nextRelated === before.related) return [];
  const next: Content = { ...contentOf(before), cues: nextCues, related: nextRelated };
  return [{ id: before.id, kind: ChangeKind.ENRICHED, mergeGroup: 0, reason, before, next }];
}

function planRetireExpired(ctx: PlanContext, op: DreamOperation, reason: string): PlannedWrite[] {
  if (op.targetMemoryId.trim() !== '' || op.targetExpectedEtag.trim() !== '')
    bad('target_memory_id is only for ACTION_MERGE');
  const before = requireMemory(ctx.byId, op.memoryId, 'memory_id');
  requireEtag(op.expectedEtag, before);
  if (before.retired !== 0 || before.last_day === '' || before.last_day >= ctx.today)
    violate('only active memories whose last_day is strictly before today may be auto-retired');
  claim(ctx.touched, before.id);
  const next: Content = { ...contentOf(before), retired: 1 };
  return [{ id: before.id, kind: ChangeKind.RETIRED_EXPIRED, mergeGroup: 0, reason, before, next }];
}

function mergedDateBounds(source: MemoryRow, target: MemoryRow): { first_day: string; last_day: string } {
  if ((source.last_day === '') !== (target.last_day === ''))
    violate('cannot auto-merge a permanent memory with an expiring memory');
  const first_day = source.first_day < target.first_day ? source.first_day : target.first_day;
  const last_day = source.last_day === '' ? '' : source.last_day > target.last_day ? source.last_day : target.last_day;
  return { first_day, last_day };
}

function planMerge(ctx: PlanContext, op: DreamOperation, reason: string, mergeGroup: number): PlannedWrite[] {
  if (op.addRelated.length > 0 || op.removeRelated.length > 0)
    bad('add_related and remove_related are only for ACTION_ENRICH');
  const source = requireMemory(ctx.byId, op.memoryId, 'memory_id');
  const target = requireMemory(ctx.byId, op.targetMemoryId, 'target_memory_id');
  if (source.id === target.id) bad('cannot merge a memory into itself');
  requireEtag(op.expectedEtag, source);
  requireEtag(op.targetExpectedEtag, target);
  if (!holds(source, ctx.today) || !holds(target, ctx.today))
    violate('ACTION_MERGE requires both source and target memories to be active');
  if (isPolarityContradiction(source.summary, target.summary))
    violate('contradictory memories cannot be auto-merged; ask the owner');
  claim(ctx.touched, source.id);
  claim(ctx.touched, target.id);
  const { first_day, last_day } = mergedDateBounds(source, target);
  const quote = mergeQuotes(target.quote, source.quote);
  const detail = mergeDetails(target.detail, source.detail);
  const cues = mergeCues([...listOf(target.cues), ...listOf(source.cues)], op.addCues);
  const mutes = [...new Set([...listOf(target.mutes), ...listOf(source.mutes)])];
  if (mutes.length > MUTES_MAX) violate(`mutes exceed limit (${String(MUTES_MAX)})`);
  const targetRelated = mergeRelatedLists(
    listOf(target.related),
    listOf(source.related),
    new Set([source.id, target.id]),
  );
  const nextSource: Content = {
    ...contentOf(source),
    retired: 1,
    merged_into: target.id,
    related: JSON.stringify([target.id]),
  };
  const nextTarget: Content = {
    ...contentOf(target),
    detail,
    cues,
    quote,
    first_day,
    last_day,
    newsletter: target.newsletter === 1 || source.newsletter === 1 ? 1 : 0,
    mutes: JSON.stringify(mutes),
    related: JSON.stringify(targetRelated),
  };
  const writes: PlannedWrite[] = [
    { id: source.id, kind: ChangeKind.MERGED_SOURCE, mergeGroup, reason, before: source, next: nextSource },
    {
      id: target.id,
      kind: ChangeKind.MERGED_TARGET,
      mergeGroup,
      reason,
      before: target,
      next: nextTarget,
      confirmedAt: Math.max(source.confirmed_at, target.confirmed_at),
    },
  ];
  const referrers = new Set(ctx.store.referencedBy(source.id));
  for (const row of ctx.byId.values()) if (row.merged_into === source.id) referrers.add(row.id);
  for (const refId of [...referrers].sort()) {
    if (refId === source.id || refId === target.id) continue;
    const ref = ctx.byId.get(refId);
    if (ref === undefined) continue;
    const nextLinks = JSON.stringify(repointedList(listOf(ref.related), refId, source.id, target.id));
    const nextMerged = ref.merged_into === source.id ? target.id : ref.merged_into;
    if (nextLinks === ref.related && nextMerged === ref.merged_into) continue;
    claim(ctx.touched, refId);
    writes.push({
      id: refId,
      kind: ChangeKind.LINK_REDIRECTED,
      mergeGroup,
      reason,
      before: ref,
      next: { ...contentOf(ref), related: nextLinks, merged_into: nextMerged },
    });
  }
  return writes;
}

interface ValidatedAsk {
  readonly kind: string;
  readonly ids: readonly string[];
}

function validateAsks(asks: readonly DreamAsk[], byId: ReadonlyMap<string, MemoryRow>): ValidatedAsk[] {
  if (asks.length > DREAM_ASKS_MAX) bad(`recorded_asks has at most ${String(DREAM_ASKS_MAX)} items`);
  return asks.map((ask) => {
    const kind = ask.kind.trim();
    if (kind === '' || longer(kind, DREAM_ASK_KIND_MAX))
      bad(`ask kind is 1 to ${String(DREAM_ASK_KIND_MAX)} characters`);
    if (looksSecret(kind)) throw memoryError('LOOKS_SECRET');
    if (ask.memoryIds.length === 0) bad('each recorded_ask needs at least one memory_id');
    const ids = [
      ...new Set(ask.memoryIds.map((raw) => requireMemory(byId, raw, 'recorded_asks.memory_ids').id)),
    ].sort();
    return { kind, ids };
  });
}

function buildAskRows(
  asks: readonly ValidatedAsk[],
  byId: ReadonlyMap<string, MemoryRow>,
  afterRev: ReadonlyMap<string, number>,
  dreamId: string,
  now: number,
): DreamAskRow[] {
  return asks.map(({ kind, ids }) => {
    const members = ids.map((id) => [id, afterRev.get(id) ?? byId.get(id)?.revision ?? 0] as const);
    return {
      ask_key: askKey(members),
      kind,
      members_json: JSON.stringify(members),
      asked_at: now,
      dream_id: dreamId,
    };
  });
}

function planAll(ctx: PlanContext, operations: readonly DreamOperation[]): PlannedWrite[] {
  if (operations.length > DREAM_OPS_MAX) bad(`operations has at most ${String(DREAM_OPS_MAX)} items`);
  const planned: PlannedWrite[] = [];
  let mergeGroup = 0;
  for (const op of operations) {
    const reason = checkReason(op.reason);
    if (op.action === Action.ENRICH) planned.push(...planEnrich(ctx, op, reason));
    else if (op.action === Action.RETIRE_EXPIRED) planned.push(...planRetireExpired(ctx, op, reason));
    else if (op.action === Action.MERGE) {
      mergeGroup += 1;
      planned.push(...planMerge(ctx, op, reason, mergeGroup));
    } else bad('operation action is required');
  }
  return planned;
}

interface PreviewDreamInput {
  readonly dreamId: string;
  readonly writer: string;
  readonly summary: string;
  readonly requestHash: string;
  readonly writes: readonly PlannedWrite[];
  readonly now: number;
  readonly today: string;
}

function previewDreamResponse({
  dreamId,
  writer,
  summary,
  requestHash,
  writes,
  now,
  today,
}: PreviewDreamInput): ApplyMemoryDreamResponse {
  const previewChanges: DreamChangeRow[] = writes.map((item, index) => ({
    dream_id: dreamId,
    seq: index + 1,
    merge_group: item.mergeGroup,
    memory_id: item.id,
    kind: item.kind,
    reason: item.reason,
    before_revision: item.before.revision,
    after_revision: item.before.revision + 1,
    before_json: snapshotOf(item.before),
    after_json: JSON.stringify(item.next),
    rolled_back_at: 0,
    rollback_revision: 0,
  }));
  const previewRun: DreamRunRow = {
    dream_id: dreamId,
    writer,
    created_at: now,
    summary: summary || `Dream (${String(previewChanges.length)} changes)`,
    request_hash: requestHash,
    change_count: previewChanges.length,
    rolled_back_at: 0,
  };
  return create(ApplyMemoryDreamResponseSchema, {
    ...(previewChanges.length > 0 ? { dream: dreamMessage(previewRun, previewChanges, today) } : {}),
    appliedCount: 0,
    recordedAskCount: 0,
    noop: true,
    replayed: false,
    dryRun: true,
  });
}

/** Executes one atomic Memory Dream run inside the caller's SQLite transaction. */
export function applyMemoryDream(
  writing: Writing,
  request: ApplyMemoryDreamRequest,
  requestHash: string,
): ApplyMemoryDreamResponse {
  const { store, writer, now } = writing;
  const dreamId = request.dreamId.trim().toLowerCase();
  if (!UUID4.test(dreamId)) bad('dream_id must be a UUID4');
  const summary = request.summary.trim();
  if (longer(summary, DREAM_SUMMARY_MAX)) bad(`summary is at most ${String(DREAM_SUMMARY_MAX)} characters`);
  if (looksSecret(summary)) throw memoryError('LOOKS_SECRET');
  const today = ownerDay(now);
  if (!request.dryRun) {
    const existing = store.dreamRun(dreamId);
    if (existing !== undefined) {
      if (existing.request_hash !== requestHash) throw memoryError('DREAM_ID_CONFLICT');
      const changes = store.dreamChanges(dreamId);
      return create(ApplyMemoryDreamResponseSchema, {
        dream: dreamMessage(existing, changes, today),
        appliedCount: existing.change_count,
        recordedAskCount: 0,
        noop: existing.change_count === 0,
        replayed: true,
        dryRun: false,
      });
    }
  }
  const all = store.memories();
  const byId = new Map(all.map((row) => [row.id, row]));
  const ctx: PlanContext = { store, byId, known: new Set(byId.keys()), touched: new Set(), today };
  const validatedAsks = validateAsks(request.recordedAsks, byId);
  const writes = planAll(ctx, request.operations);
  if (request.dryRun) return previewDreamResponse({ dreamId, writer, summary, requestHash, writes, now, today });
  if (writes.length === 0) {
    for (const ask of buildAskRows(validatedAsks, byId, new Map(), dreamId, now)) store.putDreamAsk(ask);
    return create(ApplyMemoryDreamResponseSchema, {
      appliedCount: 0,
      recordedAskCount: validatedAsks.length,
      noop: true,
      replayed: false,
      dryRun: false,
    });
  }
  const afterRev = new Map<string, number>();
  const changes: DreamChangeRow[] = writes.map((item, index) => {
    const after = amend(writing, item.before, item.next, item.confirmedAt);
    afterRev.set(item.id, after.revision);
    return {
      dream_id: dreamId,
      seq: index + 1,
      merge_group: item.mergeGroup,
      memory_id: item.id,
      kind: item.kind,
      reason: item.reason,
      before_revision: item.before.revision,
      after_revision: after.revision,
      before_json: snapshotOf(item.before),
      after_json: snapshotOf(after),
      rolled_back_at: 0,
      rollback_revision: 0,
    };
  });
  for (const ask of buildAskRows(validatedAsks, byId, afterRev, dreamId, now)) store.putDreamAsk(ask);
  const run: DreamRunRow = {
    dream_id: dreamId,
    writer,
    created_at: now,
    summary: summary || `Dream (${String(changes.length)} changes)`,
    request_hash: requestHash,
    change_count: changes.length,
    rolled_back_at: 0,
  };
  store.putDreamRun(run, changes);
  return create(ApplyMemoryDreamResponseSchema, {
    dream: dreamMessage(run, changes, today),
    appliedCount: changes.length,
    recordedAskCount: validatedAsks.length,
    noop: false,
    replayed: false,
    dryRun: false,
  });
}
