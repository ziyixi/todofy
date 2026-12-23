import { expect, it } from 'vitest';
import type { Piece } from '../piece.ts';
import { pageOf, pieceOf } from '../test/pieces.ts';
import { dayAgo, lineOf, type Work } from './words.ts';

const now = Date.parse('2026-12-22T20:00:00Z');
const day = 86_400_000;
/** What the owner reads: where the line may not end matters to nobody here. */
const read = (...of: Parameters<typeof lineOf>): string => lineOf(...of).replaceAll('\u00A0', ' ');
const work = (change: Partial<Work> = {}): Work => ({
  ready: ({ pages }: Piece) => pages.length > 0,
  rising: new Map(),
  coming: '',
  progress: null,
  wanted: '',
  spoiled: new Map(),
  ...change,
});

it('says what a piece is and how it was practised', () => {
  const piece = pieceOf('waltz', { added: now - 3 * day, opened: now - day });
  expect(read(piece, work(), true, now)).toBe('9 小节 · 还没练 · 3 天前放进来');
  // Opened today and only looked at: that is not practising.
  expect(read({ ...piece, mine: { bars: [], days: { '2026-12-22': 5 } } }, work(), true, now)).toContain('还没练');
  const played = { ...piece, opened: now, mine: { bars: [], days: { '2026-12-21': 600, '2026-12-22': 5 } } };
  expect(read(played, work(), true, now)).toBe('9 小节 · 练了 10 分钟 · 昨天练过');
  expect(read(played, work({ rising: new Map([['waltz', 0.456]]) }), true, now)).toBe(
    '9 小节 · 练了 10 分钟 · 昨天练过 · 正在传到云端，46%',
  );
});

it('says which photograph shows no staves', () => {
  const piece = pieceOf('waltz', { kind: 'pictures', added: now, pages: [[0.2], [], [0.2]].map(pageOf) });
  expect(read(piece, work(), true, now)).toBe('6 小节 · 第 2 页没认出谱 · 还没练 · 今天放进来');
});

it('says how far the reading of a new score is, and that it opens then', () => {
  const piece = pieceOf('new', { pages: [] });
  const reading = { coming: 'new', progress: { done: 2, all: 12 } };
  expect(read(piece, work(), true, now)).toBe('等着认谱');
  expect(read(piece, work({ coming: 'new' }), true, now)).toBe('正在认谱');
  expect(read(piece, work(reading), true, now)).toBe('正在认谱，第 3 页，共 12 页');
  expect(read(piece, work({ ...reading, progress: { done: 12, all: 12 } }), true, now)).toContain('第 12 页');
  expect(read(piece, work({ ...reading, wanted: 'new', rising: new Map([['new', 0.5]]) }), true, now)).toBe(
    '正在认谱，第 3 页，共 12 页，好了就打开',
  );
});

it('says where a score is whose file is not here', () => {
  const piece = pieceOf('far', { pages: [] });
  expect(read(piece, work(), false, now)).toBe('还没放到这台设备上');
  expect(read(piece, work({ coming: 'far' }), false, now)).toBe('正在取这份谱');
  expect(read(piece, work({ wanted: 'far', coming: 'far' }), false, now)).toBe('正在取这份谱，好了就打开');
  // Nothing comes without a network, or before the piece that is under way.
  expect(read(piece, work({ wanted: 'far' }), false, now)).toBe('等着取这份谱，好了就打开');
});

it('says why a score did not come', () => {
  const piece = pieceOf('torn', { pages: [] });
  const why = '这份谱没读出来，点它再试一次。';
  expect(read(piece, work({ spoiled: new Map([['torn', why]]) }), true, now)).toBe(why);
});

it('counts days as the calendar does', () => {
  const days = ['2026-12-22', '2026-12-21', '2026-12-17', '2026-10-13'];
  expect(days.map((one) => dayAgo(one, now))).toEqual(['今天', '昨天', '5 天前', '2 个月前']);
});
