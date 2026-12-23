/** The list a reader is handed and the weekly tidying (src/list.ts). Invented memories only. */
import { Memory_Kind as Kind } from '@ziyixi/proto/memory/ui/v1/memory_pb';
import { expect, it } from 'vitest';
import { listText, tidyText } from '../src/list.ts';
import type { MemoryRow } from '../src/store.ts';

const NOW = Date.parse('2026-12-22T20:00:00Z');
const DAY = 86_400_000;

const row = (id: string, more: Partial<MemoryRow> = {}): MemoryRow => ({
  id,
  revision: 1,
  summary: `Invented ${id}`,
  topic: '家里',
  kind: Kind.FACT,
  detail: '',
  cues: '[]',
  quote: 'so it is',
  first_day: '2026-12-01',
  last_day: '',
  newsletter: 0,
  mutes: '[]',
  retired: 0,
  change: 1,
  writer: 'owner',
  created_at: NOW,
  updated_at: NOW,
  confirmed_at: NOW,
  ...more,
});

it('gives each memory a line under its topic, with what a reader has to know before relying on it', () => {
  const rows = [
    row('lamp', { detail: 'more of it', last_day: '2027-01-31' }),
    row('plants', { kind: Kind.ONGOING, confirmed_at: NOW - 40 * DAY }),
    row('tea', { topic: '饮食', quote: '' }),
  ];
  expect(listText(rows, NOW).split('\n')).toEqual([
    '## 家里',
    '- lamp: Invented lamp（到 2027-01-31） +',
    '- plants: Invented plants（进行中，2026-11-12 后没有确认）',
    '## 饮食',
    '- tea: Invented tea ?',
  ]);
  expect(listText([], NOW)).toBe('');
});

it('keeps its size: preferences and decisions stay, the oldest facts are counted', () => {
  const rows = [
    row('old-fact', { confirmed_at: NOW - DAY }),
    row('new-fact'),
    row('rule', { kind: Kind.PREFERENCE, confirmed_at: NOW - 300 * DAY }),
  ];
  const lines = listText(rows, NOW, 65).split('\n');
  expect(lines).toEqual([
    '## 家里',
    '- new-fact: Invented new-fact',
    '- rule: Invented rule',
    '- （另有 1 条，用 query 查）',
  ]);
});

it('says once a week what is double, stale or without the owner’s words, and nothing about the rest', () => {
  const same = { summary: '每周二晚上下单买菜，周四取', cues: '["买菜"]' };
  const text = tidyText(
    [
      row('groceries', same),
      row('groceries-again', same),
      row('move', { kind: Kind.ONGOING, confirmed_at: NOW - 40 * DAY }),
      row('guess', { quote: '', confirmed_at: NOW - 100 * DAY }),
      row('fine'),
    ],
    NOW,
  );
  expect(text).toContain('- groceries / groceries-again');
  expect(text).toContain('- move: Invented move');
  expect(text).toContain('- guess: Invented guess');
  expect(text).not.toContain('fine');
  expect(tidyText([row('fine')], NOW).split('\n\n')).toHaveLength(1);
});
