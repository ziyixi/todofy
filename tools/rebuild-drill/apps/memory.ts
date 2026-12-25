/** What the assistants remember of the owner: every memory with its versions, in whatever state it is. */
import { DreamOperation_Action as DreamAction } from '@ziyixi/proto/memory/ui/v1/dream_pb';
import {
  MemoryUiService,
  SaveMemoryResponse_Outcome as Outcome,
} from '@ziyixi/proto/memory/ui/v1/memory_ui_service_pb';
import { Memory_Kind as Kind, Memory_State as State } from '@ziyixi/proto/memory/ui/v1/memory_pb';
import { expect } from 'vitest';
import { statusOf, taken, type AppRebuild } from '../src/account.ts';
import type { Cloud } from '../src/cloud.ts';

const page = (account: Cloud) => account.client('memory', MemoryUiService);
const memories = async (account: Cloud) => (await page(account).listMemories({})).memories;
const revisions = async (account: Cloud) =>
  (await page(account).listMemoryRevisions({ name: 'memories/-' })).memories.map(({ $typeName: _, ...row }) => row);

const LAMP = {
  memoryId: 'invented-lamp',
  summary: '客厅的灯要暖光 “2700 K” 💡',
  topic: '家里',
  kind: Kind.PREFERENCE,
  detail: '第一行\n- a list, with `code`\n- 第二项',
  cues: ['灯泡', 'light bulb'],
  quote: "I'd like it warm; not white",
};
const TRIP = {
  memoryId: 'invented-trip',
  summary: 'An invented trip to Nowhere',
  topic: 'Trips',
  kind: Kind.ONGOING,
  firstDay: '2026-01-02',
  lastDay: '2026-02-03',
};
const RULE = { memoryId: 'invented-rule', summary: '周一不开虚构的会', topic: '工作', kind: Kind.DECISION };
const OLD_EVENT = {
  memoryId: 'invented-old-event',
  summary: '一月的虚构展演',
  topic: 'Trips',
  kind: Kind.ONGOING,
  firstDay: '2026-01-01',
  lastDay: '2026-01-15',
};
const DREAM_ID = '77777777-7777-4777-8777-777777777777';

let before: Awaited<ReturnType<typeof revisions>> = [];
let beforeDreams: unknown[] = [];

export const memory: AppRebuild = {
  name: 'memory',
  namespace: 'memory-copies',
  async fill(account) {
    await taken(account, () => memories(account));
    const owner = page(account);
    for (const saved of [LAMP, TRIP, RULE, OLD_EVENT])
      expect((await owner.saveMemory(saved)).outcome).toBe(Outcome.ADDED);
    // Changed twice and brought back once; linked bidirectionally; one retired; one deleted for good.
    await owner.saveMemory({ memoryId: LAMP.memoryId, summary: '客厅的灯要冷光', newsletter: true });
    await owner.rollbackMemory({ name: `memories/${LAMP.memoryId}`, revisionId: '1' });
    await owner.saveMemory({ memoryId: LAMP.memoryId, related: [RULE.memoryId] });
    await owner.saveMemory({ memoryId: RULE.memoryId, related: [LAMP.memoryId], retired: true });
    await owner.saveMemory({ memoryId: 'invented-mistake', summary: 'Nothing of the kind', topic: 'Trips' });
    await owner.deleteMemory({ name: 'memories/invented-mistake' });
    // Run one Memory Dream (enrich + retire expired + ask dedup) and roll back one item.
    const lampNow = await owner.getMemory({ name: `memories/${LAMP.memoryId}` });
    await owner.applyMemoryDream({
      dreamId: DREAM_ID,
      summary: 'Synthetic weekly dream',
      operations: [
        {
          action: DreamAction.ENRICH,
          memoryId: LAMP.memoryId,
          expectedEtag: lampNow.etag,
          reason: 'synthetic cue',
          addCues: ['暖光'],
        },
        {
          action: DreamAction.RETIRE_EXPIRED,
          memoryId: OLD_EVENT.memoryId,
          expectedEtag: 'r1',
          reason: 'past last_day',
        },
      ],
      recordedAsks: [{ kind: 'retire_check', memoryIds: [RULE.memoryId] }],
    });
    await owner.rollbackMemoryDream({ name: `memoryDreams/${DREAM_ID}`, memoryId: LAMP.memoryId });
    before = await revisions(account);
    expect(before).toHaveLength(11);
    beforeDreams = (await owner.listMemoryDreams({})).memoryDreams.map(({ $typeName: _, ...row }) => row);
    expect(beforeDreams).toHaveLength(1);
  },
  // An assistant asks, and saves, before there is anything to answer from: an empty memory would pass for the whole one.
  async early(account) {
    const refused = { status: { httpStatus: 503, reason: 'RESTORE_RUNNING' } };
    await expect(page(account).recallMemories({})).rejects.toMatchObject(refused);
    await expect(page(account).saveMemory({ ...RULE, memoryId: 'too-early' })).rejects.toMatchObject(refused);
  },
  restored: async (account) => {
    const { modes } = await statusOf(account, 'memory');
    return modes['maintenance'] === false && (await memories(account)).length > 0;
  },
  async works(account) {
    expect(await revisions(account)).toEqual(before);
    const dreams = (await page(account).listMemoryDreams({})).memoryDreams.map(({ $typeName: _, ...row }) => row);
    expect(dreams).toEqual(beforeDreams);
    const state = Object.fromEntries((await memories(account)).map((memory) => [memory.name, memory.state]));
    expect(state).toEqual({
      'memories/invented-lamp': State.ACTIVE,
      'memories/invented-old-event': State.RETIRED,
      'memories/invented-rule': State.RETIRED,
      'memories/invented-trip': State.EXPIRED,
    });
  },
  // Reading the list and saving are counted by day, so they wait for the comparison.
  async afterSnapshot(account) {
    const owner = page(account);
    const { list } = await owner.recallMemories({});
    expect(list).toContain(`${LAMP.summary} + ↔`);
    expect(list).not.toContain(RULE.summary);
    const exact = await owner.recallMemories({ query: LAMP.memoryId });
    expect(exact.related).toMatchObject([{ memoryId: RULE.memoryId, state: State.RETIRED, flag: '[已停用]' }]);
    expect(exact.referencedBy).toMatchObject([{ memoryId: RULE.memoryId, state: State.RETIRED, flag: '[已停用]' }]);
    const [found] = (await owner.recallMemories({ query: '灯泡' })).memories;
    expect(found?.name).toBe(`memories/${LAMP.memoryId}`);
    const { memory: again } = await owner.saveMemory({ memoryId: RULE.memoryId, retired: false });
    expect(again).toMatchObject({ state: State.ACTIVE, revisionId: '3' });
    // A new one is added beside the restored ones and found by its own words.
    const { outcome } = await owner.saveMemory({
      memoryId: 'invented-kettle',
      summary: 'The kettle whistles in D minor',
      topic: 'Kitchen',
    });
    expect(outcome).toBe(Outcome.ADDED);
    const [kettle] = (await owner.recallMemories({ query: 'kettle' })).memories;
    expect(kettle?.name).toBe('memories/invented-kettle');
  },
};
