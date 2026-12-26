/** Synthetic Dream history over the real Worker, including backup and restore. */
import { randomUUID } from 'node:crypto';
import {
  DreamOperation_Action as Action,
  DreamRollbackConflict_Reason as Conflict,
} from '@ziyixi/proto/memory/ui/v1/dream_pb';
import { SaveMemoryResponse_Outcome as Outcome } from '@ziyixi/proto/memory/ui/v1/memory_ui_service_pb';
import { timestampMs } from '@ziyixi/proto/protobuf/wkt';
import { expect, it } from 'vitest';
import { refusal, until, withMemory } from './harness.ts';

const lamp = { memoryId: 'lamp', summary: 'Use a blue lamp', topic: 'Home' };
const light = { ...lamp, memoryId: 'light', summary: 'Choose a blue light', separate: true };
const merge = {
  action: Action.MERGE,
  memoryId: 'light',
  expectedEtag: 'r1',
  targetMemoryId: 'lamp',
  targetExpectedEtag: 'r1',
  reason: 'Same meaning',
};
const enrich = {
  action: Action.ENRICH,
  memoryId: 'lamp',
  expectedEtag: 'r1',
  reason: 'Add keyword',
  addCues: ['desk'],
};
const name = 'memories/lamp';

it('redacts the deleted row in SQL, reads and a new backup, even if the name and revision return', () =>
  withMemory(async (memory) => {
    const { owner } = memory;
    const dreamId = randomUUID();
    const request = { name: 'memoryDreams/' + dreamId };
    await owner.saveMemory({ ...lamp, detail: 'old detail', quote: 'old quote', mutes: ['sample.mute'] });
    await owner.applyMemoryDream({ dreamId, operations: [enrich] });
    await owner.deleteMemory({ name, etag: 'r2' });
    const rows = await memory.dreamRows('lamp');
    expect(rows).toMatchObject([{ after_revision: -1, reason: '' }]);
    for (const word of [lamp.summary, lamp.topic, 'old detail', 'old quote', 'sample.mute', 'desk', enrich.reason])
      expect(JSON.stringify(rows)).not.toContain(word);
    const tombstone = {
      memoryId: 'lamp',
      beforeSummary: '',
      afterSummary: '',
      reason: '',
      beforeRelated: [],
      afterRelated: [],
    };
    const run = await owner.getMemoryDream(request);
    expect(run.changes).toMatchObject([tombstone]);
    expect((await owner.listMemoryDreams({})).memoryDreams).toEqual([run]);
    await owner.saveMemory({ ...lamp, summary: 'New table' });
    await owner.saveMemory({ memoryId: 'lamp', summary: 'New chair', etag: 'r1' });
    await memory.startBackup();
    await until('backup', () => memory.logs.some((line) => line.includes('"backup":{"done":')));
    await memory.loseEverything();
    await until('restore', async () => {
      const reply = await memory.fetch('/api/v1/memories');
      return reply.ok && (await reply.text()).includes('New chair');
    });
    expect(await memory.dreamRows('lamp')).toEqual(rows);
    expect((await owner.rollbackMemoryDream(request)).conflicts).toMatchObject([
      { memoryId: 'lamp', reason: Conflict.DELETED_AFTER_DREAM },
    ]);
    expect(await owner.getMemory({ name })).toMatchObject({ summary: 'New chair', etag: 'r2' });
  }));

it('protects the whole merge group after deletion and still rolls back unrelated changes', () =>
  withMemory(async ({ owner }) => {
    await owner.saveMemory(lamp);
    await owner.saveMemory(light);
    await owner.saveMemory({ memoryId: 'chair', summary: 'Wooden chair', topic: 'Home' });
    const dreamId = randomUUID();
    await owner.applyMemoryDream({ dreamId, operations: [merge, { ...enrich, memoryId: 'chair' }] });
    await owner.deleteMemory({ name: 'memories/light', etag: 'r2' });
    const request = { name: 'memoryDreams/' + dreamId };
    const conflicts = [
      { memoryId: 'light', reason: Conflict.DELETED_AFTER_DREAM },
      { memoryId: 'lamp', reason: Conflict.MERGE_PEER_MODIFIED },
    ];
    expect(await owner.rollbackMemoryDream({ ...request, memoryId: 'lamp' })).toMatchObject({
      rolledBackMemoryIds: [],
      conflicts,
    });
    expect(await owner.rollbackMemoryDream(request)).toMatchObject({ rolledBackMemoryIds: ['chair'], conflicts });
    expect((await owner.getMemory({ name })).etag).toBe('r2');
  }));

it.each([false, true])('refuses a preview or merge across newsletter choices (target %s)', (newsletter) =>
  withMemory(async ({ owner }) => {
    await owner.saveMemory({ ...lamp, newsletter });
    await owner.saveMemory({ ...light, newsletter: !newsletter });
    const before = await owner.listMemories({});
    for (const dryRun of [true, false]) {
      const req = { dreamId: randomUUID(), dryRun, operations: [merge] };
      expect(await refusal(owner.applyMemoryDream(req))).toBe('DREAM_INVARIANT_VIOLATION');
      expect(await owner.listMemories({})).toEqual(before);
    }
    expect((await owner.listMemoryDreams({})).memoryDreams).toEqual([]);
  }),
);

it.each([false, true])('keeps matching newsletter choices and reminder mutes (both %s)', (newsletter) =>
  withMemory(async ({ owner }) => {
    await owner.saveMemory({ ...lamp, newsletter });
    await owner.saveMemory({ ...light, newsletter, mutes: ['todo.tasks.'] });
    await owner.applyMemoryDream({ dreamId: randomUUID(), operations: [merge] });
    expect(await owner.getMemory({ name })).toMatchObject({ newsletter, mutes: ['todo.tasks.'] });
  }),
);

it('remembers asks-only requests without exposing an empty Dream or suppressing a newer revision', () =>
  withMemory(async ({ owner }) => {
    await owner.saveMemory({ memoryId: 'tea-one', topic: '生活', summary: '上午喝乌龙茶提神', cues: ['tea'] });
    await owner.saveMemory({
      memoryId: 'tea-two',
      topic: '生活',
      summary: '早上喝乌龙茶醒脑',
      cues: ['tea'],
      separate: true,
    });
    const pair = async () => (await owner.recallMemories({ includeTidy: true })).tidy.includes('tea-one / tea-two');
    const dreamId = randomUUID();
    const req = { dreamId, recordedAsks: [{ kind: 'similar_pair', memoryIds: ['tea-one', 'tea-two'] }] };
    await owner.applyMemoryDream({ dreamId });
    await owner.applyMemoryDream({ ...req, dryRun: true });
    expect(await pair()).toBe(true);
    expect(await owner.applyMemoryDream(req)).toMatchObject({ recordedAskCount: 1, noop: true, replayed: false });
    expect(await pair()).toBe(false);
    await owner.saveMemory({ memoryId: 'tea-two', detail: '偏好炭焙乌龙' });
    expect(await pair()).toBe(true);
    const replay = await owner.applyMemoryDream(req);
    expect(replay).toMatchObject({ replayed: true, noop: true, appliedCount: 0, recordedAskCount: 0 });
    expect(replay.dream).toBeUndefined();
    expect(await pair()).toBe(true);
    expect(await refusal(owner.applyMemoryDream({ dreamId, operations: [enrich] }))).toBe('DREAM_ID_CONFLICT');
    expect((await owner.listMemoryDreams({})).memoryDreams).toEqual([]);
    const hidden = { name: 'memoryDreams/' + dreamId };
    expect(await refusal(owner.getMemoryDream(hidden))).toBe('NOT_FOUND');
    expect(await refusal(owner.rollbackMemoryDream(hidden))).toBe('NOT_FOUND');
  }));

it('keeps the newest 52 receipts of each kind independently', () =>
  withMemory(async ({ owner }) => {
    await owner.saveMemory(lamp);
    const asks = () => ({ dreamId: randomUUID(), recordedAsks: [{ kind: 'check', memoryIds: ['lamp'] }] });
    const first = asks();
    await owner.applyMemoryDream(first);
    const visible: string[] = [];
    for (let i = 0; i < 53; i++) {
      // The id breaks ties when two changes share a millisecond.
      const dreamId = '22222222-2222-4222-8222-' + String(i).padStart(12, '0');
      const replace = await owner.saveMemory({ memoryId: 'lamp', cues: ['seed'] });
      await owner.applyMemoryDream({ dreamId, operations: [{ ...enrich, expectedEtag: replace.memory?.etag ?? '' }] });
      visible.push('memoryDreams/' + dreamId);
    }
    expect((await owner.applyMemoryDream(first)).replayed).toBe(true);
    for (let i = 0; i < 52; i++) await owner.applyMemoryDream(asks());
    expect((await owner.applyMemoryDream(first)).replayed).toBe(false);
    expect(await refusal(owner.getMemoryDream({ name: visible[0] ?? '' }))).toBe('NOT_FOUND');
    const page = await owner.listMemoryDreams({ pageSize: 50 });
    expect(page.memoryDreams).toHaveLength(50);
    const rest = await owner.listMemoryDreams({ pageToken: page.nextPageToken });
    expect(rest.memoryDreams.map((run) => run.name)).toEqual(visible.slice(1, 3).reverse());
  }));

it.each(['snapshot', 'confirmed before', 'confirmed after', 'legacy'])(
  'restores the correct confirmation on undo (%s)',
  (kind) =>
    withMemory(async (memory) => {
      const { owner } = memory;
      await owner.saveMemory(lamp);
      if (kind !== 'legacy') await memory.pass(35);
      if (kind === 'confirmed before') await owner.saveMemory(lamp);
      const before = (await owner.getMemory({ name })).confirmTime;
      await owner.saveMemory(light);
      const source = (await owner.getMemory({ name: 'memories/light' })).confirmTime;
      const dreamId = randomUUID();
      await owner.applyMemoryDream({ dreamId, operations: [merge] });
      expect((await owner.getMemory({ name })).confirmTime).toEqual(source);
      let expected = before;
      if (kind === 'confirmed after') {
        const confirmed = await owner.saveMemory({ memoryId: 'lamp' });
        expect(confirmed.outcome).toBe(Outcome.CONFIRMED);
        expect(confirmed.memory?.etag).toBe('r2');
        expected = confirmed.memory?.confirmTime;
        expect(expected).not.toEqual(source);
      }
      if (kind === 'legacy') await memory.legacySnapshots();
      const result = await owner.rollbackMemoryDream({ name: 'memoryDreams/' + dreamId });
      expect(result.conflicts).toEqual([]);
      expect((await owner.getMemory({ name })).confirmTime).toEqual(expected);
      expect((await owner.getMemory({ name: 'memories/light' })).confirmTime).toEqual(source);
    }),
);

it('keeps a confirmation strictly increasing even if the clock moves back', () =>
  withMemory(async (memory) => {
    const { owner } = memory;
    await owner.saveMemory(lamp);
    await memory.pass(-1);
    const before = (await owner.getMemory({ name })).confirmTime;
    const confirmation = await owner.saveMemory(lamp);
    const after = (await owner.getMemory({ name })).confirmTime;
    expect(confirmation.memory?.confirmTime).toEqual(after);
    if (!after || !before) throw new Error('missing confirmation time');
    expect(timestampMs(after)).toBe(timestampMs(before) + 1);
  }));

it('absorbing links in a manual merge does not confirm the target', () =>
  withMemory(async (memory) => {
    const { owner } = memory;
    await owner.saveMemory(lamp);
    await owner.saveMemory({ memoryId: 'room', topic: 'Home', summary: 'A separate room' });
    await owner.saveMemory({ ...light, related: ['room'] });
    await memory.pass(35);
    const before = (await owner.getMemory({ name })).confirmTime;
    await owner.saveMemory({ memoryId: 'light', retired: true, mergedInto: 'lamp' });
    expect(await owner.getMemory({ name })).toMatchObject({ related: ['room'], confirmTime: before });
  }));
