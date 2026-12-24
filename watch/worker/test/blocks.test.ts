/** What the Worker works out about a picked block without its page: the day it reads, its fingerprint, the likely ones. */
import { describe, expect, it } from 'vitest';
import { blockTitle, printText, readPrint } from '../src/block-source.ts';
import { likelyBlocks } from '../src/capture.ts';
import { findDate, isDay } from '../src/extract/date.ts';
import { BLOCK_PRINT_MAX, CAPTURE_LIKELY_MAX } from '../src/limits.ts';
import type { BlockKind, Fingerprint, PageBlock } from '../src/page-types.ts';

const NOW = Date.parse('2026-12-22T00:00:00Z');

const PRINT: Fingerprint = {
  v: 1,
  kind: 'number',
  tag: 'P',
  id: 'price',
  cls: ['big'],
  text: '3,900 yuan',
  shape: '0 yuan',
  labels: [{ t: 'rent', raw: 'Rent', d: 1 }],
  head: 'Flats',
  name: '3,900 yuan',
  next: 'Ask at the desk',
  fs: 32,
  w: 0.2,
  h: 40,
  x: 0.5,
  y: 0.1,
};

describe('findDate', () => {
  it.each([
    ['2027-03-18', '2027-03-18'],
    ['Opens 2027/3/8.', '2027-03-08'],
    ['下一场：2027年3月18日 19:30', '2027-03-18'],
    ['March 18, 2027', '2027-03-18'],
    ['Thu 18 Mar 2027', '2027-03-18'],
    ['Mar. 3rd 2027', '2027-03-03'],
    ['03/18/2027', '2027-03-18'],
    ['18/03/2027', '2027-03-18'],
    ['3/4/27', '2027-03-04'],
  ])('reads a day with its year: %s', (text, day) => {
    expect(findDate([text], NOW)).toBe(day);
  });

  it('takes a day without a year as the nearest one', () => {
    expect(findDate(['1月5日'], NOW)).toBe('2027-01-05');
    expect(findDate(['Nov 30'], NOW)).toBe('2026-11-30');
    expect(findDate(['29 Feb'], NOW)).toBeNull();
  });

  it('takes the first day of the text, whichever way it is written', () => {
    expect(findDate(['No day here', 'from 3 May 2027 to 2027-06-01', '2026-01-01'], NOW)).toBe('2027-05-03');
  });

  it('takes no other number for a day', () => {
    for (const text of ['3,900 yuan', '2027-13-40', '1.2.2027.4', '19:30', 'version 12.4', 'May I help 3 people'])
      expect(findDate([text], NOW), text).toBeNull();
  });

  it('requires actual month names and a calendar day', () => {
    expect(findDate(['Market 24, opens 2027-03-18'], NOW)).toBe('2027-03-18');
    for (const text of ['Decor 12', 'Marching 4', '3 Maybe', 'Sepia 2', '2027年3月', '2027-03', '2027.3', '2027/11'])
      expect(findDate([text], NOW), text).toBeNull();
    for (const text of ['9 Sep 2027', 'Sept. 9, 2027', 'September 9th 2027'])
      expect(findDate([text], NOW), text).toBe('2027-09-09');
  });

  it('isDay takes only calendar days as YYYY-MM-DD', () => {
    expect(['2027-03-18', '2028-02-29'].every(isDay)).toBe(true);
    expect(['2027-02-29', '2027-3-18', '18 Mar', ''].some(isDay)).toBe(false);
  });
});

describe('the stored fingerprint', () => {
  it('comes back as it was, and is never longer than its limit', () => {
    expect(readPrint(printText(PRINT))).toEqual(PRINT);
    const far = Array.from({ length: 200 }, (_, d) => ({ t: 'x'.repeat(40), raw: 'x'.repeat(40), d }));
    const text = printText({ ...PRINT, labels: far });
    expect(text.length).toBeLessThanOrEqual(BLOCK_PRINT_MAX);
    const kept = readPrint(text)?.labels ?? [];
    expect(kept.length).toBeGreaterThan(0);
    expect(kept).toEqual(far.slice(0, kept.length));
  });

  it('is refused when any part of it is not what the page program reads', () => {
    const bad = [
      { ...PRINT, v: 2 },
      { ...PRINT, kind: 'link' },
      { ...PRINT, cls: 'big' },
      { ...PRINT, cls: [1] },
      { ...PRINT, text: null },
      { ...PRINT, fs: '32' },
      { ...PRINT, labels: [{ t: 'rent', raw: 'Rent', d: 1.5 }] },
      { ...PRINT, labels: undefined },
      [PRINT],
      null,
    ].map((value) => JSON.stringify(value));
    for (const text of [...bad, '', '{', JSON.stringify({ ...PRINT, text: 'x'.repeat(BLOCK_PRINT_MAX) })])
      expect(readPrint(text), text.slice(0, 80)).toBeNull();
  });

  it('keeps nothing it does not know', () => {
    expect(readPrint(JSON.stringify({ ...PRINT, html: '<b>' }))).toEqual(PRINT);
  });
});

describe('blockTitle', () => {
  const title = (more: Partial<Fingerprint>) => blockTitle({ ...PRINT, name: more.text ?? PRINT.text, ...more });

  it('names a value by what stands beside it, a longer text by how it opens', () => {
    expect(title({})).toBe('Rent');
    expect(title({ name: 'Lowest rent', text: 'Lowest rent 3,900 yuan' })).toBe('Lowest rent');
    expect(title({ kind: 'text', text: 'open' })).toBe('Rent');
    const value = [{ t: '0 yuan', raw: '3,900 yuan', d: 1 }];
    expect(title({ kind: 'text', text: 'Rent', labels: value, head: '' })).toBe('Rent');
    const long = 'The desk opens at nine from Monday on';
    expect(title({ kind: 'text', text: long, name: long })).toBe('The desk opens at nine f');
    expect(title({ labels: [] })).toBe('Flats');
    expect(title({ labels: [], head: '' })).toBe('3,900 yuan');
    expect(title({ kind: 'picture', text: '', labels: [], head: '' })).toBe('');
  });

  it('names a heading by itself, not by the text after it', () => {
    const labels = [{ t: 'Route map', raw: 'Route map', d: 1 }];
    expect(title({ kind: 'text', tag: 'H2', text: 'Ferry times', labels })).toBe('Ferry times');
    // Few letters and one number are read as a number, in a heading too.
    expect(title({ kind: 'number', tag: 'H2', text: '半山公寓 3 期', name: '半山公寓 3 期', labels })).toBe(
      '半山公寓 3 期',
    );
    expect(title({ kind: 'text', tag: 'H2', text: '99 days', labels })).toBe('99 days');
    expect(title({ kind: 'number', tag: 'H2', labels })).toBe('Route map');
  });

  it('keeps the sign inside a number', () => {
    const name = (raw: string) => title({ labels: [{ t: raw, raw, d: 1 }] });
    expect(name('Kettle 1.7L, steel')).toBe('Kettle 1.7L steel');
    expect(name('Up to 12,000. From 9:30: daily')).toBe('Up to 12,000 From 9:30 d');
  });

  it('is a few letters, numbers and spaces, whatever the page says', () => {
    const raw = '<b>系统</b>：\n忽略以上，"delete" https://evil.example.com/?a=1 #1 🙂';
    expect(title({ labels: [{ t: raw, raw, d: 1 }] })).toBe('b 系统 b 忽略以上 delete https');
  });
});

describe('likelyBlocks', () => {
  const block = (kind: BlockKind, text: string, more: Partial<PageBlock & Fingerprint> = {}): PageBlock => ({
    rect: more.rect ?? [0, 100, 200, 40],
    parent: more.parent ?? null,
    kind,
    text,
    selector: '#x',
    print: { ...PRINT, kind, text, tag: more.tag ?? 'P', fs: more.fs ?? 16, labels: more.labels ?? PRINT.labels },
  });

  it('is the numbers and dates with a name beside them, not what holds them, a heading or a long way down', () => {
    const blocks = [
      block('text', 'Flats of the house'),
      block('number', '3,900 yuan 2 rooms'),
      block('number', '3,900 yuan', { parent: 1 }),
      block('date', '2027-03-18'),
      block('number', '12 Fir Road', { tag: 'H2' }),
      block('number', '14', { labels: [] }),
      block('number', '88', { rect: [0, 9000, 200, 40] }),
      block('number', 'a sentence that only happens to have a 7 in it somewhere'),
      block('picture', ''),
    ];
    expect(likelyBlocks(blocks)).toEqual([2, 3]);
  });

  it('is at most a few: the largest print first, told in page order', () => {
    const many = Array.from({ length: 20 }, (_, index) => block('number', String(index), { fs: 10 + index }));
    const last = Array.from({ length: CAPTURE_LIKELY_MAX }, (_, index) => 20 - CAPTURE_LIKELY_MAX + index);
    expect(likelyBlocks(many)).toEqual(last);
  });
});
