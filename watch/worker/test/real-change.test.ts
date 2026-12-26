import { describe, expect, it } from 'vitest';
import { judge, notLoaded, Reader, type Verdict } from '../src/real-change.ts';
import { isPlaceholder, likeness, numbersOf, onlyHollow, sense } from '../src/sense.ts';

type Lines = string | readonly string[];

/** The verdict on reads given as their lines: `real`, `unclear`, or the reason a difference is small. */
function verdict(before: readonly Lines[], now: readonly Lines[]): Verdict {
  const reader = new Reader(true);
  const read = (lines: Lines) => reader.read(typeof lines === 'string' ? [lines] : lines);
  return judge(before.map(read), now.map(read));
}

function say(before: readonly Lines[], now: readonly Lines[]): string {
  const result = verdict(before, now);
  return result.kind === 'small' ? result.reason : result.kind;
}

const twice = (lines: Lines): Lines[] => [lines, lines];

describe('sense', () => {
  it.each([
    ['¥3,299', '¥ 3299.00'],
    ['Total: 1,234,567 items', 'total 1234567 items'],
    ['2027年3月18日', 'March 18, 2027'],
    ['18 Mar 2027', '2027-03-18'],
    ['2027/3/18', '2027.03.18'],
    ['Open 9:00 – 17:00', 'open 9:00-17:00'],
    ['“Sold out”', "'sold out'"],
    ['发布于 3 楼', '发布于3楼'],
    ['Storm hits14 hours ago', 'Storm hits 2 hours ago'],
    ['Yes, it is!', 'yes it is'],
    ['Updated: 13.8 released', 'updated 13.8 released'],
    ['10 / 12', '10/12'],
  ])('reads %s and %s alike', (a, b) => {
    expect(sense(a)).toBe(sense(b));
  });

  it.each([
    ['3 天', '3 周'],
    ['1.5 kg', '15 kg'],
    ['-3 °C', '3 °C'],
    ['$5', '€5'],
    ['5%', '5'],
    ['2027年3月18日', '2027年3月19日'],
    ['3.14', '3.1.4'],
    ['有货', '无货'],
    ['3-5 days', '35 days'],
    ['12:30', '1230'],
  ])('keeps %s apart from %s', (a, b) => {
    expect(sense(a)).not.toBe(sense(b));
  });

  it('keeps relative times when the watch turned the default masks off', () => {
    expect(sense('5 hours ago', false)).not.toBe(sense('6 hours ago', false));
    expect(sense('5 hours ago')).toBe(sense('6 hours ago'));
  });

  it('knows a placeholder from a value', () => {
    for (const line of ['--', 'Loading...', '加载中…', 'N/A', '...']) expect(isPlaceholder(line)).toBe(true);
    for (const line of ['0', 'Loading dock 3', '-5', 'sold out']) expect(isPlaceholder(line)).toBe(false);
  });

  it('finds the numbers, and the words that carry no fact', () => {
    expect(numbersOf(sense('from 3 to 5 on 2027-03-18'))).toEqual(['3', '5', '@2027-03-18']);
    expect(onlyHollow('please visit our shop', 'visit the shop')).toBe(true);
    expect(onlyHollow('visit our shop', 'visit our new shop')).toBe(false);
    expect(likeness('abc', 'abc')).toBe(1);
    expect(likeness('abc', 'xyz')).toBe(0);
  });

  it.each(['1,'.repeat(50_000), '.'.repeat(100_000), 'a - '.repeat(30_000), `${' '.repeat(3)}⟨`.repeat(20_000)])(
    'reads a hostile line in linear time',
    (line) => {
      const start = process.threadCpuUsage();
      sense(line);
      const { user, system } = process.threadCpuUsage(start);
      expect((user + system) / 1000).toBeLessThan(1_000);
    },
  );
});

describe('one value', () => {
  it.each<[string, Lines[], Lines[], string]>([
    ['a lower price', twice('¥3,299'), twice('¥3,199'), 'real'],
    ['the same price written otherwise', twice('¥3,299'), twice('￥3299.00'.normalize('NFKC')), 'FORMAT_ONLY'],
    ['another unit', twice('3 天'), twice('3 周'), 'real'],
    ['two reads that disagree', twice('12'), ['12', '90'], 'unclear'],
    ['a change between the two reads of the last report', ['5', '5', '5', '8'], twice('8'), 'real'],
    ['a rate that jumps', ['100.1', '100.2', '100.1', '100.3'], ['100.2', '100.4'], 'SELF_CHANGING'],
    ['a rate that went far', ['100.1', '100.2', '100.1', '100.3'], ['104.1', '104.2'], 'real'],
    ['a slow drift', ['100', '100.3', '100.6', '100.9', '101.2', '101.5'], twice('101.8'), 'real'],
    ['a date written otherwise', twice('2027年3月18日'), ['March 18, 2027', '2027-03-18'], 'FORMAT_ONLY'],
    ['an earlier date', twice('2027年3月18日'), twice('2027年1月14日'), 'real'],
    ['a price gone', twice('¥3,299'), twice('缺货'), 'real'],
    ['a minus sign', twice('3 °C'), twice('-3 °C'), 'real'],
    ['a value that was an outlier and now stays', ['5', '5', '8', '5', '8', '8', '8'], twice('8'), 'real'],
    ['hollow words around the value', twice('only 3 seats'), twice('only the 3 seats'), 'WORDING_ONLY'],
  ])('%s', (_, before, now, want) => {
    expect(say(before, now)).toBe(want);
  });
});

describe('a longer text', () => {
  const two = ['甲公告', '乙公告'];
  const three = ['丙公告', '甲公告', '乙公告'];
  const long = 'The museum is closed on Mondays';
  it.each<[string, Lines[], Lines[], string]>([
    ['one more notice', twice(two), twice(three), 'real'],
    ['a notice that came between the last reads', [two, two, two, three], twice(three), 'real'],
    ['a notice that went between the last reads', [two, two, two, ['甲公告']], twice(['甲公告']), 'real'],
    [
      'recommendations taking turns',
      [
        ['标题', '推荐一'],
        ['标题', '推荐二'],
        ['标题', '推荐三'],
        ['标题', '推荐一'],
      ],
      [
        ['标题', '推荐四'],
        ['标题', '推荐二'],
      ],
      'SELF_CHANGING',
    ],
    ['another order', twice(two), twice(['乙公告', '甲公告']), 'FORMAT_ONLY'],
    ['a relative time', twice(['Storm hits14 hours ago', 'x']), twice(['Storm hits15 hours ago', 'x']), 'FORMAT_ONLY'],
    ['other hollow words', twice([long, 'a']), twice(['A museum is closed on the Mondays', 'a']), 'WORDING_ONLY'],
    ['another day', twice([long, 'a']), twice(['The museum is closed on Sundays', 'a']), 'real'],
    [
      'a line split in two',
      twice(['Tickets from 12 May at the box office', 'x']),
      twice(['Tickets from 12 May', 'at the box office', 'x']),
      'FORMAT_ONLY',
    ],
    [
      'a counter beside the text',
      [
        ['Opening hours of the museum', '1,201 people are reading'],
        ['Opening hours of the museum', '1,207 people are reading'],
      ],
      [
        ['Opening hours of the museum', '1,300 people are reading'],
        ['Opening hours of the museum', '1,311 people are reading'],
      ],
      'SELF_CHANGING',
    ],
    [
      'a number in a sentence that stays put',
      twice(['Title', '14 rooms are left']),
      twice(['Title', '3 rooms are left']),
      'real',
    ],
  ])('%s', (_, before, now, want) => {
    expect(say(before, now)).toBe(want);
  });

  it('tells what came and what went', () => {
    const result = verdict(twice(['标题', '甲公告', '乙公告']), twice(['标题', '丙公告', '乙公告']));
    expect(result).toEqual({ kind: 'real', added: new Set(['丙公告']), removed: new Set(['甲公告']) });
  });

  it('tells what was first taken for noise once it stays (a site whose servers answered in turn)', () => {
    // Told: 14 rooms. One read saw the new page, the next the old one again; then the new page stays.
    const old = ['Title', '14 rooms are left'];
    const fresh = ['Title', '3 rooms are left'];
    const reads = [old, old, fresh, old];
    let told = '';
    for (let i = 0; i < 4 && told === ''; i++) {
      const now = say(reads, [fresh, fresh]);
      if (now === 'real') told = `after ${i}`;
      reads.push(fresh);
    }
    expect(told).not.toBe('');
  });

  it('tells a line that did not load once and one that left for good', () => {
    const all = ['Title', 'Notice A', 'Notice B'];
    const less = ['Title', 'Notice A'];
    expect(say([all, all, less, all, less], twice(less))).toBe('SELF_CHANGING');
    expect(say([all, all, less, all, less, less, less], twice(less))).toBe('real');
    // Told once with it, never seen with it again: the page stands still without it.
    expect(say([all, less, all, less, all, less, less, less], twice(less))).toBe('SELF_CHANGING');
    expect(say([all, less, less, less, less, less, less, less], twice(less))).toBe('real');
  });

  describe('beside recommendations that take turns', () => {
    const page = (price: string, ...picks: string[]) => [
      'Desk lamp',
      price,
      'Add to cart',
      'You may like',
      ...picks,
      'About us',
    ];
    const seen = [
      page('¥329', 'Oak chair', 'Blue mug', 'Tea tray'),
      page('¥329', 'Red vase', 'Blue mug', 'Wall clock'),
    ];

    it('drops a pick that is in both reads by chance, and one that is in neither', () => {
      const now = [
        page('¥329', 'Soap dish', 'Bath mat', 'Coat rack'),
        page('¥329', 'Soap dish', 'Door bell', 'Ink pen'),
      ];
      expect(say(seen, now)).toBe('SELF_CHANGING');
      expect(say([...seen, page('¥329', 'Ink pen', 'Tea tray', 'Bread bin')], twice(now[0] ?? []))).toBe(
        'SELF_CHANGING',
      );
    });

    it('tells the price at once, and only the price', () => {
      const now = [
        page('¥299', 'Soap dish', 'Bath mat', 'Coat rack'),
        page('¥299', 'Soap dish', 'Door bell', 'Ink pen'),
      ];
      expect(verdict(seen, now)).toEqual({ kind: 'real', added: new Set(['¥299']), removed: new Set(['¥329']) });
    });

    it('tells the new items when the watch is for new items', () => {
      const reader = new Reader(true);
      const now = [
        page('¥329', 'Soap dish', 'Bath mat', 'Coat rack'),
        page('¥329', 'Soap dish', 'Door bell', 'Ink pen'),
      ];
      const result = judge(
        seen.map((lines) => reader.read(lines)),
        now.map((lines) => reader.read(lines)),
        true,
      );
      expect(result.kind === 'real' && [...result.added]).toEqual(['soap dish']);
    });
  });
});

it('knows a page that has not loaded from one that lost its text', () => {
  const reader = new Reader(true);
  expect(notLoaded(reader.read(['5']), reader.read(['--']))).toBe(true);
  expect(notLoaded(reader.read(['5']), reader.read(['Loading...', '--']))).toBe(true);
  expect(notLoaded(reader.read(['5']), reader.read(['Sold out']))).toBe(false);
});
