/**
 * Memory Dream runtime tests in workerd (../../docs/design.md):
 * T3 (quote byte-for-byte preservation + zero invented quotes + date bounds),
 * T4 (contradiction rejection), T5 (0-write noop + idempotent replay + dream_asks dedup),
 * T6 (full & single-item rollback restoring content + links + owner-edit conflict protection + deleted link warning),
 * atomic etag abort, pagination, extended include_tidy clues, and v1/v2/v3 backup restore.
 * Every memory is 100% synthetic.
 */
import {
  DreamChange_Kind as ChangeKind,
  DreamOperation_Action as Action,
  DreamRollbackConflict_Reason as ConflictReason,
} from '@ziyixi/proto/memory/ui/v1/dream_pb';
import { Memory_Kind as Kind, Memory_State as State } from '@ziyixi/proto/memory/ui/v1/memory_pb';
import { describe, expect, it } from 'vitest';
import { addDays, ownerDay } from '../../src/days.ts';
import { refusal, until, withMemory } from './harness.ts';

const UUID_1 = '11111111-1111-4111-8111-111111111111';
const UUID_2 = '22222222-2222-4222-8222-222222222222';
const UUID_3 = '33333333-3333-4333-8333-333333333333';
const UUID_4 = '44444444-4444-4444-8444-444444444444';
const UUID_5 = '55555555-5555-4555-8555-555555555555';
const UUID_6 = '66666666-6666-4666-8666-666666666666';

describe('Memory Dream: invariants, idempotency, rollback, and backups', () => {
  it('T3: preserves quotes byte-for-byte, merges both quotes & dates, never invents quotes, and guards bounds', () =>
    withMemory(async (memory) => {
      const assistant = memory.assistant('synthetic-dream');
      const today = ownerDay(Date.now());
      const firstDay = addDays(today, -30);
      const lastDay = addDays(today, 30);
      await memory.owner.saveMemory({
        memoryId: 'lamp-a',
        summary: '客厅的灯偏好暖光',
        topic: '家里',
        kind: Kind.PREFERENCE,
        quote: '客厅灯一定要 2700K 暖光',
        firstDay,
        lastDay: addDays(today, 10),
      });
      await memory.owner.saveMemory({
        memoryId: 'lamp-b',
        summary: '客厅灯泡用暖色温',
        topic: '家里',
        kind: Kind.PREFERENCE,
        quote: 'Warm light only in living room',
        firstDay: addDays(today, -10),
        lastDay,
        separate: true,
      });
      await memory.owner.saveMemory({
        memoryId: 'inferred-a',
        summary: '周三下午常去公园散步',
        topic: '生活',
      });
      await memory.owner.saveMemory({
        memoryId: 'inferred-b',
        summary: '星期三午后会去公园走走',
        topic: '生活',
        separate: true,
      });
      await memory.owner.saveMemory({
        memoryId: 'old-event',
        summary: '一月的合成展销会',
        topic: '计划',
        kind: Kind.ONGOING,
        quote: '展销会一月底结束',
        firstDay: '2026-01-01',
        lastDay: '2026-01-31',
      });
      await memory.owner.saveMemory({
        memoryId: 'perm-note',
        summary: '桌面保持整洁',
        topic: '家里',
      });

      // Reject retiring a memory without last_day
      expect(
        await refusal(
          assistant.applyMemoryDream({
            dreamId: UUID_1,
            operations: [
              {
                action: Action.RETIRE_EXPIRED,
                memoryId: 'perm-note',
                expectedEtag: 'r1',
                reason: 'invalid retire without last_day',
              },
            ],
          }),
        ),
      ).toBe('DREAM_INVARIANT_VIOLATION');

      // Reject merging permanent memory with expiring memory
      expect(
        await refusal(
          assistant.applyMemoryDream({
            dreamId: UUID_1,
            operations: [
              {
                action: Action.MERGE,
                memoryId: 'lamp-a',
                expectedEtag: 'r1',
                targetMemoryId: 'perm-note',
                targetExpectedEtag: 'r1',
                reason: 'invalid permanent vs expiring merge',
              },
            ],
          }),
        ),
      ).toBe('DREAM_INVARIANT_VIOLATION');

      // Reject merging when combined quotes exceed 500 chars
      await memory.owner.saveMemory({
        memoryId: 'long-q-1',
        summary: '合成长原话一',
        topic: '工作',
        quote: 'a'.repeat(300),
      });
      await memory.owner.saveMemory({
        memoryId: 'long-q-2',
        summary: '合成长原话二',
        topic: '工作',
        quote: 'b'.repeat(300),
        separate: true,
      });
      expect(
        await refusal(
          assistant.applyMemoryDream({
            dreamId: UUID_1,
            operations: [
              {
                action: Action.MERGE,
                memoryId: 'long-q-1',
                expectedEtag: 'r1',
                targetMemoryId: 'long-q-2',
                targetExpectedEtag: 'r1',
                reason: 'quote overflow',
              },
            ],
          }),
        ),
      ).toBe('DREAM_INVARIANT_VIOLATION');

      // Valid batch: ENRICH + RETIRE_EXPIRED + MERGE (quoted) + MERGE (unquoted)
      const applied = await assistant.applyMemoryDream({
        dreamId: UUID_1,
        summary: '每周例行整理',
        operations: [
          {
            action: Action.ENRICH,
            memoryId: 'perm-note',
            expectedEtag: 'r1',
            reason: 'add search cue',
            addCues: ['tidy desk'],
          },
          {
            action: Action.RETIRE_EXPIRED,
            memoryId: 'old-event',
            expectedEtag: 'r1',
            reason: 'past last_day',
          },
          {
            action: Action.MERGE,
            memoryId: 'lamp-b',
            expectedEtag: 'r1',
            targetMemoryId: 'lamp-a',
            targetExpectedEtag: 'r1',
            reason: 'exact duplicate warm lamp preference',
            addCues: ['暖光'],
          },
          {
            action: Action.MERGE,
            memoryId: 'inferred-b',
            expectedEtag: 'r1',
            targetMemoryId: 'inferred-a',
            targetExpectedEtag: 'r1',
            reason: 'exact duplicate unquoted walk',
          },
        ],
      });
      expect(applied.noop).toBe(false);
      expect(applied.appliedCount).toBe(6);

      const lampA = await memory.owner.getMemory({ name: 'memories/lamp-a' });
      expect(lampA.quote).toBe('客厅灯一定要 2700K 暖光 / Warm light only in living room');
      expect(lampA.firstDay).toBe(firstDay);
      expect(lampA.lastDay).toBe(lastDay);
      expect(lampA.cues).toContain('暖光');

      const lampB = await memory.owner.getMemory({ name: 'memories/lamp-b' });
      expect(lampB.state).toBe(State.RETIRED);
      expect(lampB.mergedInto).toBe('lamp-a');
      expect(lampB.related).toEqual(['lamp-a']);

      const inferredA = await memory.owner.getMemory({ name: 'memories/inferred-a' });
      expect(inferredA.quote).toBe('');

      const oldEvent = await memory.owner.getMemory({ name: 'memories/old-event' });
      expect(oldEvent.state).toBe(State.RETIRED);
      expect(oldEvent.quote).toBe('展销会一月底结束');
      expect(oldEvent.summary).toBe('一月的合成展销会');
    }));

  it('T4: blocks auto-merging contradictory Chinese or English memories with zero DB writes', () =>
    withMemory(async (memory) => {
      const assistant = memory.assistant('synthetic-dream');
      await memory.owner.saveMemory({ memoryId: 'zh-no-meet', summary: '早上十点前不开会', topic: '工作' });
      await memory.owner.saveMemory({
        memoryId: 'zh-ok-meet',
        summary: '早上十点前可以开会',
        topic: '工作',
        separate: true,
      });
      await memory.owner.saveMemory({ memoryId: 'en-win', summary: 'Prefer window seat', topic: 'Trips' });
      await memory.owner.saveMemory({
        memoryId: 'en-no-win',
        summary: 'Never book window seat',
        topic: 'Trips',
        separate: true,
      });

      expect(
        await refusal(
          assistant.applyMemoryDream({
            dreamId: UUID_1,
            operations: [
              {
                action: Action.MERGE,
                memoryId: 'zh-no-meet',
                expectedEtag: 'r1',
                targetMemoryId: 'zh-ok-meet',
                targetExpectedEtag: 'r1',
                reason: 'attempt contradictory zh merge',
              },
            ],
          }),
        ),
      ).toBe('DREAM_INVARIANT_VIOLATION');

      expect(
        await refusal(
          assistant.applyMemoryDream({
            dreamId: UUID_2,
            operations: [
              {
                action: Action.MERGE,
                memoryId: 'en-no-win',
                expectedEtag: 'r1',
                targetMemoryId: 'en-win',
                targetExpectedEtag: 'r1',
                reason: 'attempt contradictory en merge',
              },
            ],
          }),
        ),
      ).toBe('DREAM_INVARIANT_VIOLATION');

      expect((await memory.owner.listMemoryDreams({})).memoryDreams).toEqual([]);
      expect((await memory.owner.getMemory({ name: 'memories/zh-no-meet' })).state).toBe(State.ACTIVE);
      expect((await memory.owner.getMemory({ name: 'memories/en-no-win' })).state).toBe(State.ACTIVE);
    }));

  it('T5: no-op Dream does 0 writes, dream_id replays idempotently, conflicts on mismatch, and dream_asks dedupes tidy', () =>
    withMemory(async (memory) => {
      const assistant = memory.assistant('synthetic-dream');
      await memory.owner.saveMemory({
        memoryId: 'tea-one',
        summary: '上午喝乌龙茶提神',
        topic: '生活',
        cues: ['tea'],
      });
      await memory.owner.saveMemory({
        memoryId: 'tea-two',
        summary: '早上喝乌龙茶醒脑',
        topic: '生活',
        cues: ['tea'],
        separate: true,
      });

      // Empty operations + empty asks -> 0 writes
      const empty = await assistant.applyMemoryDream({ dreamId: UUID_1 });
      expect(empty).toMatchObject({ noop: true, appliedCount: 0, recordedAskCount: 0, replayed: false });
      expect(empty.dream).toBeUndefined();
      expect((await memory.owner.listMemoryDreams({})).memoryDreams).toEqual([]);

      // ENRICH with already-present cue -> 0 writes
      const redundant = await assistant.applyMemoryDream({
        dreamId: UUID_2,
        operations: [
          {
            action: Action.ENRICH,
            memoryId: 'tea-one',
            expectedEtag: 'r1',
            reason: 'duplicate cue',
            addCues: ['tea'],
          },
        ],
      });
      expect(redundant).toMatchObject({ noop: true, appliedCount: 0, replayed: false });
      expect((await memory.owner.getMemory({ name: 'memories/tea-one' })).etag).toBe('r1');
      expect((await memory.owner.listMemoryDreams({})).memoryDreams).toEqual([]);

      // Real apply + idempotent replay + conflicting dream_id
      const req = {
        dreamId: UUID_3,
        summary: 'Add cue and record similar pair ask',
        operations: [
          {
            action: Action.ENRICH,
            memoryId: 'tea-one',
            expectedEtag: 'r1',
            reason: 'add zh cue',
            addCues: ['乌龙茶'],
          },
        ],
        recordedAsks: [{ kind: 'similar_pair', memoryIds: ['tea-one', 'tea-two'] }],
      };
      const first = await assistant.applyMemoryDream(req);
      expect(first).toMatchObject({ noop: false, appliedCount: 1, recordedAskCount: 1, replayed: false });
      const replay = await assistant.applyMemoryDream(req);
      expect(replay).toMatchObject({ appliedCount: 1, replayed: true });
      expect((await memory.owner.getMemory({ name: 'memories/tea-one' })).etag).toBe('r2');

      expect(
        await refusal(
          assistant.applyMemoryDream({
            ...req,
            summary: 'different payload with same dream_id',
          }),
        ),
      ).toBe('DREAM_ID_CONFLICT');

      // Combined ENRICH(tea-one r1->r2) + recordedAsks([tea-one, tea-two]) binds post-Dream rev (tea-one@r2+tea-two@r1)
      // and suppresses tea-one / tea-two in include_tidy immediately without needing a second call!
      const suppressed = await assistant.recallMemories({ includeTidy: true });
      expect(suppressed.tidy).not.toContain('tea-one / tea-two');

      // Once tea-two is edited (r1 -> r2), the pair reappears in include_tidy!
      await memory.owner.saveMemory({ memoryId: 'tea-two', detail: '偏好炭焙乌龙' });
      const reappeared = await assistant.recallMemories({ includeTidy: true });
      expect(reappeared.tidy).toContain('tea-one / tea-two');

      // An asks-only call keeps a hidden receipt and suppresses the pair again.
      const asksOnly = await assistant.applyMemoryDream({
        dreamId: UUID_4,
        recordedAsks: [{ kind: 'similar_pair', memoryIds: ['tea-two', 'tea-one'] }],
      });
      expect(asksOnly).toMatchObject({ noop: true, appliedCount: 0, recordedAskCount: 1 });
      expect((await memory.owner.listMemoryDreams({})).memoryDreams).toHaveLength(1);
      expect((await assistant.recallMemories({ includeTidy: true })).tidy).not.toContain('tea-one / tea-two');
    }));

  it('T6: supports single-item & full rollback restoring content+links, protects owner edits, and skips deleted targets', () =>
    withMemory(async (memory) => {
      const assistant = memory.assistant('synthetic-dream');
      await memory.owner.saveMemory({ memoryId: 'anchor', summary: '工作区锚点', topic: '工作', cues: ['desk'] });
      await memory.owner.saveMemory({ memoryId: 'dup-a', summary: '书桌朝北摆放', topic: '工作', quote: '书桌朝北' });
      await memory.owner.saveMemory({
        memoryId: 'dup-b',
        summary: '办公桌面向北方',
        topic: '工作',
        quote: 'Desk faces north',
        separate: true,
      });
      await memory.owner.saveMemory({
        memoryId: 'watcher',
        summary: '窗户遮光帘安排',
        topic: '工作',
        related: ['dup-a'],
      });
      // Chained retired memory whose merged_into points to dup-a even after its related list was cleared.
      await memory.owner.saveMemory({
        memoryId: 'legacy-a',
        summary: '最早的书桌朝向笔记',
        topic: '工作',
        separate: true,
      });
      await memory.owner.saveMemory({ memoryId: 'legacy-a', retired: true, mergedInto: 'dup-a' });
      await memory.owner.saveMemory({ memoryId: 'legacy-a', retired: true, clearedLists: ['related'] });
      await memory.owner.saveMemory({
        memoryId: 'exp-item',
        summary: '旧的临时活动',
        topic: '计划',
        firstDay: '2026-01-01',
        lastDay: '2026-01-15',
      });
      await memory.owner.saveMemory({ memoryId: 'temp-target', summary: '稍后删除的目标', topic: '工作' });

      // Atomic etag failure aborts whole batch with 0 writes
      expect(
        await refusal(
          assistant.applyMemoryDream({
            dreamId: UUID_1,
            operations: [
              {
                action: Action.RETIRE_EXPIRED,
                memoryId: 'exp-item',
                expectedEtag: 'r1',
                reason: 'expired',
              },
              {
                action: Action.ENRICH,
                memoryId: 'anchor',
                expectedEtag: 'r99',
                reason: 'stale etag',
                addCues: ['should-not-commit'],
              },
            ],
          }),
        ),
      ).toBe('ETAG_MISMATCH');
      expect((await memory.owner.getMemory({ name: 'memories/exp-item' })).state).toBe(State.EXPIRED);

      // Apply batch: ENRICH(anchor) + RETIRE_EXPIRED(exp-item) + MERGE(dup-a -> dup-b, redirecting watcher)
      const applied = await assistant.applyMemoryDream({
        dreamId: UUID_2,
        summary: 'Consolidate desk memories',
        operations: [
          {
            action: Action.ENRICH,
            memoryId: 'anchor',
            expectedEtag: 'r1',
            reason: 'link to temp-target',
            addCues: ['workspace'],
            addRelated: ['temp-target'],
          },
          {
            action: Action.RETIRE_EXPIRED,
            memoryId: 'exp-item',
            expectedEtag: 'r1',
            reason: 'ended in Jan',
          },
          {
            action: Action.MERGE,
            memoryId: 'dup-a',
            expectedEtag: 'r1',
            targetMemoryId: 'dup-b',
            targetExpectedEtag: 'r1',
            reason: 'exact duplicate desk direction',
          },
        ],
      });
      expect(applied.appliedCount).toBe(6);
      expect(applied.dream?.changes.map((c) => c.kind)).toEqual([
        ChangeKind.ENRICHED,
        ChangeKind.RETIRED_EXPIRED,
        ChangeKind.MERGED_SOURCE,
        ChangeKind.MERGED_TARGET,
        ChangeKind.LINK_REDIRECTED,
        ChangeKind.LINK_REDIRECTED,
      ]);
      expect((await memory.owner.getMemory({ name: 'memories/watcher' })).related).toEqual(['dup-b']);
      expect((await memory.owner.getMemory({ name: 'memories/legacy-a' })).mergedInto).toBe('dup-b');

      // 1) Single-item rollback of MERGE (by passing watcher) restores entire merge_group atomically!
      const undoMerge = await memory.owner.rollbackMemoryDream({
        name: `memoryDreams/${UUID_2}`,
        memoryId: 'watcher',
        requestId: UUID_3,
      });
      expect(undoMerge.conflicts).toEqual([]);
      expect(undoMerge.rolledBackMemoryIds.sort()).toEqual(['dup-a', 'dup-b', 'legacy-a', 'watcher']);
      expect((await memory.owner.getMemory({ name: 'memories/dup-a' })).state).toBe(State.ACTIVE);
      expect((await memory.owner.getMemory({ name: 'memories/dup-a' })).mergedInto).toBe('');
      expect((await memory.owner.getMemory({ name: 'memories/dup-b' })).quote).toBe('Desk faces north');
      expect((await memory.owner.getMemory({ name: 'memories/watcher' })).related).toEqual(['dup-a']);
      expect((await memory.owner.getMemory({ name: 'memories/legacy-a' })).mergedInto).toBe('dup-a');
      expect(undoMerge.dream?.rolledBack).toBe(false);

      // 2) Owner edits `anchor` after Dream -> full rollback restores `exp-item`, skips `anchor` with conflict!
      await memory.owner.saveMemory({ memoryId: 'anchor', summary: '主人最新修改的工作区锚点' });
      const undoRest = await memory.owner.rollbackMemoryDream({
        name: `memoryDreams/${UUID_2}`,
        requestId: UUID_4,
      });
      expect(undoRest.rolledBackMemoryIds).toEqual(['exp-item']);
      expect(undoRest.conflicts).toMatchObject([
        {
          memoryId: 'anchor',
          reason: ConflictReason.MODIFIED_AFTER_DREAM,
          dreamAfterEtag: 'r2',
          currentEtag: 'r3',
          currentWriter: 'owner',
          currentSummary: '主人最新修改的工作区锚点',
        },
      ]);
      // Owner's edit is untouched!
      expect((await memory.owner.getMemory({ name: 'memories/anchor' })).summary).toBe('主人最新修改的工作区锚点');
      expect((await memory.owner.getMemory({ name: 'memories/exp-item' })).state).toBe(State.EXPIRED);

      // 3) Rollback when a pre-dream linked target was permanently deleted -> skips dead link + returns warning
      await memory.owner.saveMemory({
        memoryId: 'has-link',
        summary: '带旧链接的记忆',
        topic: '工作',
        related: ['temp-target'],
      });
      await assistant.applyMemoryDream({
        dreamId: UUID_5,
        operations: [
          {
            action: Action.ENRICH,
            memoryId: 'has-link',
            expectedEtag: 'r1',
            reason: 'drop temp link',
            removeRelated: ['temp-target'],
          },
        ],
      });
      await memory.owner.deleteMemory({ name: 'memories/temp-target' });
      const undoWithWarn = await memory.owner.rollbackMemoryDream({ name: `memoryDreams/${UUID_5}` });
      expect(undoWithWarn.conflicts).toEqual([]);
      expect(undoWithWarn.rolledBackMemoryIds).toEqual(['has-link']);
      expect(undoWithWarn.warnings.length).toBe(1);
      expect((await memory.owner.getMemory({ name: 'memories/has-link' })).related).toEqual([]);
      expect(undoWithWarn.dream?.rolledBack).toBe(true);
    }));

  it('surfaces expired, retired-link, and unlinked detail mentions in include_tidy, and paginates ListMemoryDreams', () =>
    withMemory(async (memory) => {
      const assistant = memory.assistant('synthetic-dream');
      await memory.owner.saveMemory({
        memoryId: 'past-trip',
        summary: '过期合成行程',
        topic: 'Trips',
        firstDay: '2026-01-01',
        lastDay: '2026-01-10',
      });
      await memory.owner.saveMemory({ memoryId: 'retired-ref', summary: '已停用参考', topic: '工作' });
      await memory.owner.saveMemory({
        memoryId: 'active-hub',
        summary: '活跃总览',
        topic: '工作',
        detail: '具体安排见 target-detail 这条记录',
        related: ['retired-ref'],
      });
      await memory.owner.saveMemory({ memoryId: 'target-detail', summary: '被提及的目标', topic: '工作' });
      await memory.owner.saveMemory({ memoryId: 'retired-ref', retired: true });

      const { tidy } = await assistant.recallMemories({ includeTidy: true });
      expect(tidy).toContain('past-trip');
      expect(tidy).toContain('active-hub -> retired-ref ([已停用])');
      expect(tidy).toContain('active-hub mentions target-detail');

      await assistant.applyMemoryDream({
        dreamId: UUID_1,
        summary: 'First run',
        operations: [{ action: Action.RETIRE_EXPIRED, memoryId: 'past-trip', expectedEtag: 'r1', reason: 'expired' }],
      });
      await assistant.applyMemoryDream({
        dreamId: UUID_2,
        summary: 'Second run',
        operations: [
          {
            action: Action.ENRICH,
            memoryId: 'active-hub',
            expectedEtag: 'r1',
            reason: 'link detail mention',
            addRelated: ['target-detail'],
            removeRelated: ['retired-ref'],
          },
        ],
      });

      const page1 = await memory.owner.listMemoryDreams({ pageSize: 1 });
      expect(page1.memoryDreams).toHaveLength(1);
      expect(page1.nextPageToken).not.toBe('');
      const page2 = await memory.owner.listMemoryDreams({ pageSize: 1, pageToken: page1.nextPageToken });
      expect(page2.memoryDreams).toHaveLength(1);
      expect(page2.nextPageToken).toBe('');
      const fetched = await memory.owner.getMemoryDream({ name: `memoryDreams/${UUID_1}` });
      expect(fetched.summary).toBe('First run');
    }));

  it('leaves the last confirmation as it was: tidying, undoing and mending links confirm nothing', () =>
    withMemory(async (memory) => {
      const assistant = memory.assistant('synthetic-dream');
      const desk = { memoryId: 'standing-desk', summary: '打算换一张可以升降的桌子', topic: '家里' };
      await memory.owner.saveMemory({ ...desk, kind: Kind.ONGOING, quote: '想换张升降桌' });
      await memory.owner.saveMemory({ memoryId: 'old-shop', summary: 'Invented furniture shop', topic: '家里' });
      await memory.pass(35);
      const unconfirmed = async () => (await memory.owner.recallMemories({})).list.includes('后没有确认');
      expect(await unconfirmed()).toBe(true);
      await assistant.applyMemoryDream({
        dreamId: UUID_1,
        operations: [
          {
            action: Action.ENRICH,
            memoryId: 'standing-desk',
            expectedEtag: 'r1',
            reason: 'synthetic link',
            addCues: ['desk'],
            addRelated: ['old-shop'],
          },
        ],
      });
      expect(await unconfirmed()).toBe(true);
      await memory.owner.deleteMemory({ name: 'memories/old-shop', etag: 'r1' });
      expect(await unconfirmed()).toBe(true);
      // The owner says that it still holds, then so does a merge with one confirmed later.
      await memory.owner.saveMemory(desk);
      expect(await unconfirmed()).toBe(false);
      await memory.pass(35);
      await memory.owner.saveMemory({ ...desk, memoryId: 'desk-again', kind: Kind.ONGOING, separate: true });
      const merge = { action: Action.MERGE, memoryId: 'desk-again', expectedEtag: 'r1', reason: 'the same' };
      await assistant.applyMemoryDream({
        dreamId: UUID_2,
        operations: [{ ...merge, targetMemoryId: 'standing-desk', targetExpectedEtag: 'r3' }],
      });
      expect(await unconfirmed()).toBe(false);
    }));

  it('restores legacy v1 and v2 backups cleanly into schema_version=3', () =>
    withMemory(async (memory) => {
      // v1 -> v3
      await memory.seedV1BackupAndLose();
      await until('v1 restore into v3', async () => {
        const answer = await memory.fetch('/api/v1/memories');
        return answer.ok && (await answer.text()).includes('Legacy warm light');
      });
      expect((await memory.owner.listMemories({})).memories).toHaveLength(1);
      expect((await memory.owner.getMemory({ name: 'memories/legacy-lamp' })).related).toEqual([]);
      expect((await memory.owner.listMemoryDreams({})).memoryDreams).toEqual([]);

      // v2 -> v3
      await memory.seedV2BackupAndLose();
      await until('v2 restore into v3', async () => {
        const answer = await memory.fetch('/api/v1/memories');
        return answer.ok && (await answer.text()).includes('V2 warm light');
      });
      expect((await memory.owner.listMemories({})).memories).toHaveLength(2);
      const exactV2 = await memory.assistant('synthetic').recallMemories({ query: 'v2-lamp' });
      expect(exactV2.related).toMatchObject([{ memoryId: 'v2-switch' }]);
    }));

  it('backs up and restores full v3 store with dream_runs, dream_changes, and dream_asks', () =>
    withMemory(async (memory) => {
      await memory.owner.saveMemory({ memoryId: 'v3-lamp', summary: 'V3 warm light', topic: '家里' });
      await memory.owner.saveMemory({
        memoryId: 'v3-lamp-dup',
        summary: 'V3 warm light fixture',
        topic: '家里',
        separate: true,
      });
      await memory.assistant('synthetic-dream').applyMemoryDream({
        dreamId: UUID_6,
        summary: 'V3 backup dream',
        operations: [
          { action: Action.ENRICH, memoryId: 'v3-lamp', expectedEtag: 'r1', reason: 'cue', addCues: ['warm'] },
        ],
        recordedAsks: [{ kind: 'similar_pair', memoryIds: ['v3-lamp', 'v3-lamp-dup'] }],
      });
      await memory.startBackup();
      await until('v3 backup stored', () => memory.logs.some((line) => line.includes('"backup":{"done":')));
      await memory.loseEverything();
      await until('v3 restore complete', async () => {
        const answer = await memory.fetch('/api/v1/memories');
        return answer.ok && (await answer.text()).includes('V3 warm light');
      });
      expect((await memory.owner.listMemories({})).memories).toHaveLength(2);
      const restoredDream = await memory.owner.getMemoryDream({ name: `memoryDreams/${UUID_6}` });
      expect(restoredDream.summary).toBe('V3 backup dream');
      expect(restoredDream.changes).toHaveLength(1);
    }));

  it('supports zero-write dry_run preview and cleans orphan dream_asks on permanent deletion', () =>
    withMemory(async (memory) => {
      const assistant = memory.assistant('synthetic-dream');
      await memory.owner.saveMemory({ memoryId: 'preview-a', summary: '书架靠东墙摆放', topic: '家里', quote: '东墙' });
      await memory.owner.saveMemory({
        memoryId: 'preview-b',
        summary: '书柜靠东面墙放',
        topic: '家里',
        quote: 'East wall shelf',
        separate: true,
      });
      await memory.owner.saveMemory({
        memoryId: 'preview-exp',
        summary: '一月的合成市集',
        topic: '计划',
        firstDay: '2026-01-01',
        lastDay: '2026-01-15',
      });
      await memory.owner.saveMemory({
        memoryId: 'preview-ask',
        summary: '每周末去湖边跑步',
        topic: '生活',
        kind: Kind.ONGOING,
      });
      await memory.pass(35);

      const batch = {
        dreamId: UUID_1,
        summary: 'Preview first',
        operations: [
          {
            action: Action.RETIRE_EXPIRED,
            memoryId: 'preview-exp',
            expectedEtag: 'r1',
            reason: 'past last_day',
          },
          {
            action: Action.MERGE,
            memoryId: 'preview-b',
            expectedEtag: 'r1',
            targetMemoryId: 'preview-a',
            targetExpectedEtag: 'r1',
            reason: 'exact duplicate shelf placement',
          },
        ],
        recordedAsks: [{ kind: 'stale_ongoing', memoryIds: ['preview-ask'] }],
      };

      // 1) dry_run: true validates everything and returns full preview changes with strictly ZERO writes!
      const preview = await assistant.applyMemoryDream({ ...batch, dryRun: true });
      expect(preview).toMatchObject({
        dryRun: true,
        noop: true,
        replayed: false,
        appliedCount: 0,
        recordedAskCount: 0,
      });
      expect(preview.dream?.changes).toHaveLength(3);
      expect(preview.dream?.changes.map((c) => [c.memoryId, c.kind, c.beforeRevisionId, c.afterRevisionId])).toEqual([
        ['preview-exp', ChangeKind.RETIRED_EXPIRED, '1', '2'],
        ['preview-b', ChangeKind.MERGED_SOURCE, '1', '2'],
        ['preview-a', ChangeKind.MERGED_TARGET, '1', '2'],
      ]);
      // Zero SQLite writes: memories, revisions, dream_runs, and dream_asks all unchanged!
      expect((await memory.owner.getMemory({ name: 'memories/preview-a' })).etag).toBe('r1');
      expect((await memory.owner.getMemory({ name: 'memories/preview-b' })).state).toBe(State.ACTIVE);
      expect((await memory.owner.getMemory({ name: 'memories/preview-exp' })).state).toBe(State.EXPIRED);
      expect((await memory.owner.listMemoryDreams({})).memoryDreams).toEqual([]);
      expect((await assistant.recallMemories({ includeTidy: true })).tidy).toContain('- preview-ask: ');

      // 2) Same dream_id commits cleanly with dryRun: false!
      const committed = await assistant.applyMemoryDream(batch);
      expect(committed).toMatchObject({
        dryRun: false,
        noop: false,
        replayed: false,
        appliedCount: 3,
        recordedAskCount: 1,
      });
      expect((await assistant.recallMemories({ includeTidy: true })).tidy).not.toContain('- preview-ask: ');

      // 3) Permanently deleting preview-ask cleans its dream_asks entry, so recreating preview-ask (r1) surfaces again!
      await memory.owner.deleteMemory({ name: 'memories/preview-ask' });
      await memory.owner.saveMemory({
        memoryId: 'preview-ask',
        summary: '每周末去湖边跑步',
        topic: '生活',
        kind: Kind.ONGOING,
      });
      await memory.pass(35);
      expect((await assistant.recallMemories({ includeTidy: true })).tidy).toContain('- preview-ask: ');
    }));
});
