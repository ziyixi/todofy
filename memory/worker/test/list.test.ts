/** The list a reader is handed and the weekly tidying (src/list.ts). Invented memories only. */
import { Memory_Kind as Kind } from '@ziyixi/proto/memory/ui/v1/memory_pb';
import { expect, it } from 'vitest';
import { LIST_MAX_CHARS } from '../src/limits.ts';
import { EMPTY_HINT, listText, missingTopicHint, tidyText, topicListText, topicNames } from '../src/list.ts';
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
  related: '[]',
  merged_into: '',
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
  expect(listText(rows, NOW, undefined, new Set(['lamp', 'tea'])).split('\n')).toEqual([
    '## 家里',
    '- lamp: Invented lamp（到 2027-01-31） + ↔',
    '- plants: Invented plants（进行中，2026-11-12 后没有确认）',
    '## 饮食',
    '- tea: Invented tea ↔ ?',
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
    '- （另有 1 条，用 topic 展开或 query 查）',
  ]);
});

it('expands one exact topic sorted by weight, including older facts hidden in the L0 index', () => {
  const rows = [
    row('old-fact', { confirmed_at: NOW - 2 * DAY, detail: 'extra detail' }),
    row('new-fact', { confirmed_at: NOW - DAY }),
    row('rule', { kind: Kind.PREFERENCE, confirmed_at: NOW - 300 * DAY }),
    row('other-prefix', { topic: '家里-旧' }),
    row('tea', { topic: '饮食' }),
  ];
  expect(listText(rows, NOW, 70)).toContain('- （另有 1 条，用 topic 展开或 query 查）');
  expect(topicListText(rows, '家里', NOW).split('\n')).toEqual([
    '## 家里',
    '- rule: Invented rule',
    '- new-fact: Invented new-fact',
    '- old-fact: Invented old-fact +',
  ]);
  expect(topicListText(rows, '不存在', NOW)).toBe('');
  expect(topicNames(rows)).toEqual(['家里', '家里-旧', '饮食']);
  expect(missingTopicHint(topicNames(rows))).toBe(
    'No active memories under this topic. Available topics: 家里, 家里-旧, 饮食.',
  );
  expect(missingTopicHint([])).toBe(EMPTY_HINT);
});

it('never silently truncates a single topic over 12,000 chars and names how many rows were omitted', () => {
  const body = '合成测试条目内容'.repeat(20); // 160 chars per summary
  const rows = Array.from({ length: 90 }, (_, at) =>
    row(`item-${String(at).padStart(2, '0')}`, {
      topic: '大主题',
      summary: `${String(at).padStart(2, '0')} ${body}`,
      kind: at === 89 ? Kind.PREFERENCE : Kind.FACT,
      confirmed_at: NOW - at * DAY,
    }),
  );
  const text = topicListText(rows, '大主题', NOW);
  expect(text.length).toBeLessThanOrEqual(LIST_MAX_CHARS);
  const lines = text.split('\n');
  expect(lines[0]).toBe('## 大主题');
  expect(lines[1]).toContain('- item-89: ');
  const last = lines.at(-1) ?? '';
  const match = /^- （另有 (\d+) 条未列出，用 query 查）$/.exec(last);
  expect(match).not.toBeNull();
  const omitted = Number(match?.[1]);
  const shown = lines.length - 2;
  expect(omitted).toBeGreaterThan(0);
  expect(shown + omitted).toBe(rows.length);

  // Exact fit needs no overflow notice; one character tighter must report the omitted count explicitly.
  const pair = [row('a'), row('b', { confirmed_at: NOW - DAY })];
  const exact = topicListText(pair, '家里', NOW, 1000);
  expect(topicListText(pair, '家里', NOW, exact.length)).toBe(exact);
  const tight = topicListText(pair, '家里', NOW, exact.length - 1);
  expect(tight).toMatch(/- （另有 \d+ 条未列出，用 query 查）$/);
  // Even a tiny cap reports every omitted row rather than dropping rows silently.
  expect(topicListText(pair, '家里', NOW, 10).split('\n')).toEqual(['## 家里', '- （另有 2 条未列出，用 query 查）']);
});

it('says what is double, stale or without the owner’s words, and nothing about the rest', () => {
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
  expect(text).toContain('memory_dream');
  expect(text).toContain('dry_run: true');
  expect(text).not.toContain('memory_save');
  expect(text).not.toContain('Compare what you yourself remember');
  expect(text).toContain('- groceries / groceries-again');
  expect(text).toContain('- move: Invented move');
  expect(text).toContain('- guess: Invented guess');
  expect(text).not.toContain('fine');
  expect(tidyText([row('fine')], NOW).split('\n\n')).toHaveLength(1);
});

it('surfaces expired, retired-link, and unlinked detail mentions, and suppresses asked revision keys', () => {
  const same = { summary: '每周二晚上下单买菜，周四取', cues: '["买菜"]' };
  const rows = [
    row('groceries', same),
    row('groceries-again', same),
    row('move', { kind: Kind.ONGOING, confirmed_at: NOW - 40 * DAY }),
    row('expired-trip', { last_day: '2026-12-10' }),
    row('old-ref', { retired: 1 }),
    row('hub-item', { related: '["old-ref"]', detail: 'Related to other-item in notes.' }),
    row('other-item'),
  ];
  const full = tidyText(rows, NOW);
  expect(full).toContain('- groceries / groceries-again');
  expect(full).toContain('- move: Invented move');
  expect(full).toContain('- expired-trip: Invented expired-trip（到 2026-12-10）');
  expect(full).toContain('- hub-item -> old-ref ([已停用])');
  expect(full).toContain('- hub-item mentions other-item');

  const suppressed = tidyText(rows, NOW, new Set(['groceries@r1+groceries-again@r1', 'move@r1']));
  expect(suppressed).not.toContain('groceries / groceries-again');
  expect(suppressed).not.toContain('move: Invented move');
  expect(suppressed).toContain('expired-trip');
});

it('counts the lines that a part leaves out, and takes a link in either direction for a mention', () => {
  const expired = (count: number) =>
    Array.from({ length: count }, (_, at) => row(`trip-${String(at)}`, { last_day: '2026-12-10' }));
  expect(tidyText(expired(8), NOW)).not.toContain('另有');
  const text = tidyText(expired(11), NOW);
  expect(text.split('\n').filter((line) => line.startsWith('- trip-'))).toHaveLength(8);
  expect(text.split('\n').at(-1)).toBe('- （另有 3 条未列出）');

  const hub = row('hub-item', { detail: 'Related to other-item in notes.' });
  expect(tidyText([hub, row('other-item')], NOW)).toContain('- hub-item mentions other-item');
  expect(tidyText([hub, row('other-item', { related: '["hub-item"]' })], NOW)).not.toContain('mentions');
});
