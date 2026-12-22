/** Search and likeness (src/words.ts), over the invented memories and questions of ../../docs/experiment.md. */
import { readFileSync } from 'node:fs';
import { URL as NodeURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { closePairs, closeTo, matches, words, type Worded } from '../src/words.ts';

interface Exam {
  readonly memories: readonly Worded[];
  readonly queries: readonly { readonly query: string; readonly want: readonly string[] }[];
}
const exam = JSON.parse(readFileSync(new NodeURL('./fixtures/search-exam.json', import.meta.url), 'utf8')) as Exam;
const { memories } = exam;
const ids = (found: readonly Worded[]): string[] => found.map(({ id }) => id);

describe('words', () => {
  it('cuts Latin endings, and takes Chinese two characters at a time', () => {
    expect(words('Flights, booked ＡＮＡ')).toEqual(['flight', 'book', 'ana']);
    expect(words('订机票 去')).toEqual(['订机', '机票', '去']);
  });
});

describe('a search', () => {
  it('finds what assistants looked for in 9 of 10 recorded questions', () => {
    const missed = exam.queries.filter(({ query, want }) => {
      const found = ids(matches(memories, query));
      return !want.some((id) => found.includes(id));
    });
    expect(missed.length / exam.queries.length).toBeLessThan(0.1);
  });

  it('answers a name with that memory first, few memories for a word, and none for what no memory says', () => {
    expect(ids(matches(memories, 'memories/hotel-quiet'))[0]).toBe('hotel-quiet');
    expect(ids(matches(memories, '酒店')).length).toBeLessThanOrEqual(3);
    expect(matches(memories, 'zyzzyva')).toEqual([]);
    expect(matches([], '酒店')).toEqual([]);
  });
});

describe('likeness', () => {
  it('shows a memory said in other words, and nothing for something new', () => {
    const again = { summary: '坐飞机喜欢靠窗，能直飞就直飞', cues: ['机票'] };
    expect(ids(closeTo(memories, again))[0]).toBe('flights-window');
    expect(closeTo(memories, { summary: '每个月给绿萝换一次盆', cues: ['绿萝'] })).toEqual([]);
  });

  it('pairs two memories that say the same', () => {
    const one = memories.find(({ id }) => id === 'no-lamb');
    if (one === undefined) throw new Error('the exam lost a memory');
    const pairs = closePairs([...memories, { ...one, id: 'no-lamb-again' }], 5);
    expect(pairs[0]?.map(({ id }) => id)).toEqual(['no-lamb', 'no-lamb-again']);
  });
});
