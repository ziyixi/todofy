/** Unit tests for memory associations (src/links.ts): normalization, caps, 1-hop expansion and link repointing. */
import { Memory_State as State } from '@ziyixi/proto/memory/ui/v1/memory_pb';
import { describe, expect, it } from 'vitest';
import {
  backlinkMessages,
  checkTargetsExist,
  mergeRelatedLists,
  normalizeRelated,
  relatedMessages,
  repointedList,
  RETIRED_FLAG,
} from '../src/links.ts';
import type { MemoryRow } from '../src/store.ts';

const TODAY = '2026-12-20';

const row = (id: string, overrides: Partial<MemoryRow> = {}): MemoryRow => ({
  id,
  revision: 1,
  summary: `Invented ${id}`,
  topic: '家里',
  kind: 1,
  detail: '',
  cues: '[]',
  quote: 'Invented quote',
  first_day: '2026-12-01',
  last_day: '',
  newsletter: 0,
  mutes: '[]',
  retired: 0,
  change: 1,
  writer: 'owner',
  created_at: 1,
  updated_at: 1,
  confirmed_at: 1,
  related: '[]',
  merged_into: '',
  ...overrides,
});

describe('normalizeRelated & validation', () => {
  it('strips memories/ prefix, deduplicates, sorts, and rejects self-links or invalid/excess targets', () => {
    expect(normalizeRelated(['memories/b-item', 'a-item', 'b-item'], 'self-item')).toEqual(['a-item', 'b-item']);
    expect(() => normalizeRelated(['self-item'], 'self-item')).toThrow(/cannot link to itself/);
    expect(() => normalizeRelated(['Bad Name'], 'self-item')).toThrow(/memory_id/);
    const tooMany = Array.from({ length: 21 }, (_, at) => `target-${String(at)}`);
    expect(() => normalizeRelated(tooMany, 'self-item')).toThrow(/at most 20/);
  });

  it('refuses dangling targets with LINK_TARGET_NOT_FOUND without echoing private IDs', () => {
    const known = new Set(['alpha', 'beta']);
    expect(() => {
      checkTargetsExist(['alpha', 'beta'], known);
    }).not.toThrow();
    expect(() => {
      checkTargetsExist(['alpha', 'missing-secret-name'], known);
    }).toThrow();
    try {
      checkTargetsExist(['missing-secret-name'], known);
    } catch (error) {
      expect(String(error)).not.toContain('missing-secret-name');
    }
  });
});

describe('1-hop expansion and merge helpers', () => {
  it('flags retired and expired neighbors with [已停用] and orders active backlinks first', () => {
    const rows = [row('active-a'), row('retired-b', { retired: 1 }), row('expired-c', { last_day: '2026-12-10' })];
    const byId = new Map(rows.map((r) => [r.id, r]));
    expect(relatedMessages(['retired-b', 'active-a', 'expired-c'], byId, TODAY)).toMatchObject([
      { memoryId: 'active-a', state: State.ACTIVE, flag: '' },
      { memoryId: 'expired-c', state: State.EXPIRED, flag: RETIRED_FLAG },
      { memoryId: 'retired-b', state: State.RETIRED, flag: RETIRED_FLAG },
    ]);
    expect(backlinkMessages(['retired-b', 'expired-c', 'active-a'], byId, TODAY).map((m) => m.memoryId)).toEqual([
      'active-a',
      'expired-c',
      'retired-b',
    ]);
  });

  it('merges outgoing links without self-links and repoints incoming links cleanly', () => {
    expect(mergeRelatedLists(['c', 'a'], ['b', 'd', 'c'], new Set(['a', 'b']))).toEqual(['c', 'd']);
    expect(repointedList(['old-id', 'other'], 'watcher', 'old-id', 'new-id')).toEqual(['new-id', 'other']);
    expect(repointedList(['old-id', 'new-id'], 'watcher', 'old-id', 'new-id')).toEqual(['new-id']);
    expect(repointedList(['old-id'], 'new-id', 'old-id', 'new-id')).toEqual([]);
  });
});
