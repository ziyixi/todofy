/** What a save, a read, a rollback and a deletion do, as an assistant and as the owner; and the backup's restore. */
import { SaveMemoryResponse_Outcome as Outcome } from '@ziyixi/proto/memory/ui/v1/memory_ui_service_pb';
import {
  Memory_Change as Change,
  Memory_Kind as Kind,
  Memory_State as State,
} from '@ziyixi/proto/memory/ui/v1/memory_pb';
import { describe, expect, it } from 'vitest';
import { refusal, until, withMemory } from './harness.ts';

const DESK = { memoryId: 'standing-desk', summary: '站着办公，桌子高 105 厘米', topic: '家里', cues: ['桌子', 'desk'] };
const TEA = {
  memoryId: 'tea',
  summary: '下午只喝不含咖啡因的茶',
  topic: '饮食',
  quote: '下午别给我咖啡因',
  kind: Kind.PREFERENCE,
};

describe('saving', () => {
  it('adds, corrects and confirms, and says who did it', () =>
    withMemory(async (memory) => {
      const dot = memory.assistant('openai');
      const added = await dot.saveMemory(DESK);
      expect(added).toMatchObject({ outcome: Outcome.ADDED, hint: '' });
      expect(added.memory).toMatchObject({ name: 'memories/standing-desk', writer: 'openai', revisionId: '1' });
      expect(added.memory).toMatchObject({ kind: Kind.FACT, state: State.ACTIVE, change: Change.ADDED, etag: 'r1' });
      const again = await dot.saveMemory({ memoryId: 'standing-desk', summary: DESK.summary });
      expect(again).toMatchObject({ outcome: Outcome.CONFIRMED, memory: { revisionId: '1' } });
      const corrected = await memory.owner.saveMemory({ memoryId: 'standing-desk', summary: '桌子高 110 厘米' });
      expect(corrected.memory).toMatchObject({ writer: 'owner', revisionId: '2', topic: '家里', cues: DESK.cues });
      expect((await memory.assistant().saveMemory(TEA)).memory?.writer).toBe('unnamed');
      expect((await memory.assistant('owner').saveMemory({ ...TEA, detail: 'more' })).memory?.writer).toBe('unnamed');
    }));

  it('forgets the owner’s words when the text changes, and empties a list only when told', () =>
    withMemory(async ({ owner }) => {
      await owner.saveMemory({ ...TEA, cues: ['茶'], mutes: ['todo.tasks.tea'] });
      const kept = await owner.saveMemory({ memoryId: 'tea', topic: '习惯' });
      expect(kept.memory).toMatchObject({ quote: TEA.quote, cues: ['茶'], mutes: ['todo.tasks.tea'] });
      const next = await owner.saveMemory({ memoryId: 'tea', summary: '晚上只喝水', clearedLists: ['mutes'] });
      expect(next.memory).toMatchObject({ quote: '', cues: ['茶'], mutes: [] });
    }));

  it('holds back what is close to a memory, and takes it as another one when told', () =>
    withMemory(async (memory) => {
      const api = memory.assistant('openai');
      await api.saveMemory(DESK);
      const second = { ...DESK, memoryId: 'desk-height', summary: '桌子高度 105 厘米，站着办公' };
      const held = await api.saveMemory(second);
      expect(held).toMatchObject({ outcome: Outcome.NOT_SAVED_SIMILAR, similar: [{ name: 'memories/standing-desk' }] });
      expect(held.memory).toBeUndefined();
      expect(held.hint).toContain('Nothing was saved');
      expect((await api.saveMemory({ ...second, separate: true })).outcome).toBe(Outcome.ADDED);
      expect((await memory.owner.listMemories({})).memories).toHaveLength(2);
    }));

  it('refuses secrets, bad input and a memory that changed meanwhile, and repeats no text in a log', () =>
    withMemory(async ({ owner, logs }) => {
      await owner.saveMemory(DESK);
      const refused = (more: object) => refusal(owner.saveMemory({ ...TEA, ...more }));
      expect(await refused({ detail: '密码是 hunter2-invented' })).toBe('LOOKS_SECRET');
      for (const more of [
        { memoryId: 'Not A Name' },
        { summary: ' ' },
        { summary: 'x'.repeat(201) },
        { firstDay: '2026-02-30' },
        { lastDay: '2020-01-01' },
        { cues: Array.from({ length: 13 }, (_, at) => `cue ${String(at)}`) },
        { mutes: ['not a key'] },
        { clearedLists: ['summary'] },
      ])
        expect([more, await refused(more)]).toEqual([more, 'BAD_REQUEST']);
      expect(await refused({ retired: true })).toBe('NOT_FOUND');
      expect(await refusal(owner.saveMemory({ memoryId: 'standing-desk', summary: 'x', etag: 'r9' }))).toBe(
        'ETAG_MISMATCH',
      );
      expect(logs.join('\n')).not.toMatch(/hunter2|站着办公/);
    }));

  it('keeps at most 24 topics', () =>
    withMemory(async ({ owner }) => {
      for (let at = 0; at < 24; at += 1)
        await owner.saveMemory({ memoryId: `m${String(at)}`, summary: `s${String(at)}`, topic: `t${String(at)}` });
      expect(await refusal(owner.saveMemory(DESK))).toBe('TOPICS_FULL');
      expect((await owner.saveMemory({ ...DESK, topic: 't3' })).outcome).toBe(Outcome.ADDED);
    }));
});

describe('reading', () => {
  it('hands over the list, then what matches, and only what holds', () =>
    withMemory(async (memory) => {
      const api = memory.assistant('openai');
      expect(await api.recallMemories({})).toMatchObject({ list: '', memories: [], tidy: '' });
      // An empty memory stays empty, or an older backup could not come back into it.
      const year = { startDay: '2026-01-01', endDay: '2026-12-31' };
      expect((await memory.owner.queryMemoryUse(year)).uses).toEqual([]);
      await api.saveMemory(DESK);
      await api.saveMemory(TEA);
      const over = { memoryId: 'trip', summary: '去年去了山里', topic: '出行', firstDay: '2025-01-01' };
      const expired = await api.saveMemory({ ...over, lastDay: '2025-01-09' });
      expect(expired).toMatchObject({ memory: { state: State.EXPIRED } });
      expect(expired.hint).toContain('last day is over');
      const { list, hint } = await api.recallMemories({});
      expect(list).toBe(`## 家里\n- standing-desk: ${DESK.summary} ?\n## 饮食\n- tea: ${TEA.summary}`);
      expect(hint).toContain('never permits an action');
      const found = await api.recallMemories({ query: '我的桌子该多高' });
      expect(found.memories).toMatchObject([{ name: 'memories/standing-desk', etag: '' }]);
      expect((await api.recallMemories({ query: 'trip' })).memories).toMatchObject([{ state: State.EXPIRED }]);
      expect((await api.recallMemories({ query: '山里' })).hint).toContain('Nothing matches');
    }));

  it('says once a week to a scheduled run what to tidy, and counts who reads', () =>
    withMemory(async (memory) => {
      const api = memory.assistant('openai');
      await api.saveMemory({ ...DESK, kind: Kind.ONGOING });
      expect((await api.recallMemories({})).tidy).toBe('');
      expect((await api.recallMemories({ scheduledRun: true })).tidy).toContain('Once a week');
      expect((await api.recallMemories({ scheduledRun: true })).tidy).toBe('');
      await memory.owner.recallMemories({ query: 'desk' });
      const day = new Date(Date.now() - 8 * 3_600_000).toISOString().slice(0, 10);
      const uses = await memory.owner.queryMemoryUse({ startDay: '2026-01-01', endDay: day });
      expect(uses.uses).toMatchObject([
        { reader: 'openai', listCount: 1, searchCount: 0, saveCount: 1 },
        { reader: 'owner', listCount: 0, searchCount: 1, saveCount: 0 },
        { reader: 'schedule', listCount: 2 },
      ]);
      expect(await memory.signals()).not.toContain('memory_unread');
      await memory.pass(35);
      expect(await memory.signals()).toContain('memory_unread');
      const { list, tidy } = await api.recallMemories({ scheduledRun: true });
      expect(list).toContain('后没有确认');
      expect(tidy).toContain('- standing-desk: ');
    }));

  it('expands one topic, reports single-topic overflow and missing topics, and refuses query with topic', () =>
    withMemory(async (memory) => {
      const api = memory.assistant('openai');
      // Empty store: topic lookup gives the empty hint and records no usage.
      const empty = await api.recallMemories({ topic: '家里' });
      expect(empty.list).toBe('');
      expect(empty.hint).toContain('Nothing is remembered yet');
      expect((await memory.owner.queryMemoryUse({ startDay: '2026-01-01', endDay: '2026-12-31' })).uses).toEqual([]);

      // Fill over 12,000 chars of PREFERENCE rows in one topic so an older FACT in another topic is hidden in L0.
      const pad = '合成测试长摘要'.repeat(25); // 175 chars
      for (let at = 0; at < 72; at += 1) {
        await api.saveMemory({
          memoryId: `archive-${String(at).padStart(2, '0')}`,
          summary: `档案第 ${String(at).padStart(2, '0')} 条 ${pad}`,
          topic: '档案',
          kind: Kind.PREFERENCE,
          separate: true,
        });
      }
      await api.saveMemory({ ...DESK, detail: '支架可调到 120 厘米' });
      await api.saveMemory(TEA);
      await api.saveMemory({
        memoryId: 'old-trip',
        summary: '前年去了海边',
        topic: '出行',
        firstDay: '2024-01-01',
        lastDay: '2024-01-05',
      });

      // L0 hides the FACT in 家里 and points callers to topic expansion or query.
      const index = await api.recallMemories({});
      expect(index.list).toContain('## 家里\n- （另有 1 条，用 topic 展开或 query 查）');
      expect(index.list).not.toContain('standing-desk');

      // L1 expands 家里 and reveals the FACT hidden in L0, with a hint explaining `+` -> query.
      const home = await api.recallMemories({ topic: '家里' });
      expect(home.list).toBe(`## 家里\n- standing-desk: ${DESK.summary} + ?`);
      expect(home.hint).toContain('query');
      expect(home.hint).toContain('never permits an action');

      // Single topic >12,000 chars explicitly reports the omitted row count instead of silently truncating.
      const big = await api.recallMemories({ topic: '档案' });
      expect(big.list.length).toBeLessThanOrEqual(12_000);
      const bigLines = big.list.split('\n');
      const overflow = /^- （另有 (\d+) 条未列出，用 query 查）$/.exec(bigLines.at(-1) ?? '');
      expect(overflow).not.toBeNull();
      expect(bigLines.length - 2 + Number(overflow?.[1])).toBe(72);

      // Unknown or expired-only topics return an empty list and name the currently active topics.
      for (const topic of ['不存在', '出行']) {
        const missing = await api.recallMemories({ topic });
        expect(missing.list).toBe('');
        expect(missing.hint).toContain('Available topics: ');
        expect(missing.hint).toContain('档案');
        expect(missing.hint).toContain('家里');
        expect(missing.hint).toContain('饮食');
        expect(missing.hint).not.toContain('出行');
      }

      // Passing both query and topic is refused as BAD_REQUEST without logging either value.
      expect(await refusal(api.recallMemories({ query: '桌子', topic: '家里' }))).toBe('BAD_REQUEST');
      expect(memory.logs.join('\n')).not.toMatch(/桌子|家里/);
    }));

  it('returns tidy clues on demand with include_tidy without touching the scheduled_run weekly lock', () =>
    withMemory(async (memory) => {
      const api = memory.assistant('openai');
      await api.saveMemory({ ...DESK, kind: Kind.ONGOING });
      await memory.pass(35);

      // Repeated include_tidy: true calls always return tidy clues and leave the weekly lock untouched.
      const first = await api.recallMemories({ includeTidy: true });
      const second = await api.recallMemories({ includeTidy: true });
      expect(first.tidy).toContain('Once a week');
      expect(first.tidy).toContain('- standing-desk: ');
      expect(second.tidy).toBe(first.tidy);

      // scheduled_run still gets its weekly tidy once, then locks out a second scheduled_run in the same week.
      expect((await api.recallMemories({ scheduledRun: true })).tidy).toContain('Once a week');
      expect((await api.recallMemories({ scheduledRun: true })).tidy).toBe('');

      // Even after scheduled_run locked the week, include_tidy: true still returns tidy clues.
      const afterLock = await api.recallMemories({ includeTidy: true });
      expect(afterLock.tidy).toContain('Once a week');
      expect(afterLock.tidy).toContain('- standing-desk: ');
    }));
});

describe('the history', () => {
  it('has every change, and gives an earlier text back', () =>
    withMemory(async ({ owner }) => {
      await owner.saveMemory(TEA);
      await owner.saveMemory({ memoryId: 'tea', summary: '晚上只喝水' });
      const retired = await owner.saveMemory({ memoryId: 'tea', retired: true });
      expect(retired.memory).toMatchObject({ state: State.RETIRED, change: Change.RETIRED, summary: '晚上只喝水' });
      expect((await owner.recallMemories({})).list).toBe('');
      const back = await owner.rollbackMemory({ name: 'memories/tea', revisionId: '1', etag: 'r3' });
      expect(back).toMatchObject({ summary: TEA.summary, quote: TEA.quote, state: State.ACTIVE, revisionId: '4' });
      const { memories } = await owner.listMemoryRevisions({ name: 'memories/tea' });
      expect(memories.map(({ change }) => change)).toEqual([
        Change.RESTORED,
        Change.RETIRED,
        Change.EDITED,
        Change.ADDED,
      ]);
      const first = await owner.listMemoryRevisions({ name: 'memories/-', pageSize: 3 });
      const rest = await owner.listMemoryRevisions({ name: 'memories/-', pageSize: 3, pageToken: first.nextPageToken });
      expect([...first.memories, ...rest.memories].map(({ revisionId }) => revisionId)).toEqual(['4', '3', '2', '1']);
      expect(await refusal(owner.rollbackMemory({ name: 'memories/tea', revisionId: '9' }))).toBe('REVISION_NOT_FOUND');
    }));

  it('is gone with a memory the owner deletes', () =>
    withMemory(async ({ owner }) => {
      await owner.saveMemory(TEA);
      await owner.saveMemory(DESK);
      await owner.deleteMemory({ name: 'memories/tea', etag: 'r1' });
      expect(await refusal(owner.getMemory({ name: 'memories/tea' }))).toBe('NOT_FOUND');
      const { memories } = await owner.listMemoryRevisions({ name: 'memories/-' });
      expect(memories.map(({ name }) => name)).toEqual(['memories/standing-desk']);
    }));
});

describe('the backup', () => {
  it('brings the memories back with their history', () =>
    withMemory(async (memory) => {
      const { owner, logs } = memory;
      await owner.saveMemory(TEA);
      await owner.saveMemory({ memoryId: 'tea', detail: 'an invented detail' });
      await memory.startBackup();
      await until('the backup', () => logs.some((line) => line.includes('"backup":{"done":')));
      await memory.loseEverything();
      await until('the restore', async () => {
        const answer = await memory.fetch('/api/v1/memories');
        return answer.ok && (await answer.text()).includes('an invented detail');
      });
      expect((await owner.listMemoryRevisions({ name: 'memories/tea' })).memories).toHaveLength(2);
    }));
});
